import asyncio
import json
import logging
import os

from livekit import rtc
from livekit.agents import AutoSubscribe, JobContext, WorkerOptions, cli
from livekit.plugins import deepgram

from oystehr_client import post_scribe_results
from pipeline import run_pipeline

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s — %(message)s",
)
logger = logging.getLogger("agent")


async def entrypoint(ctx: JobContext):
    logger.info("=== entrypoint called, room: %s ===", ctx.room.name)
    logger.info(
        "env check — GEMINI_API_KEY=%s DEEPGRAM_API_KEY=%s",
        bool(os.environ.get("GEMINI_API_KEY")),
        bool(os.environ.get("DEEPGRAM_API_KEY")),
    )

    # Log all participants already in room
    for p in ctx.room.remote_participants.values():
        logger.info("existing participant: identity=%s name=%s", p.identity, p.name)

    # provider_left fires when the provider (non-agent) participant disconnects.
    # We use this instead of room.disconnected because LiveKit closes the room ~20s
    # after the provider leaves (departure timeout), which cancels our entrypoint before
    # the pipeline can run. Triggering on participant_disconnected lets us start the
    # pipeline well within that window.
    provider_left = asyncio.Event()

    @ctx.room.on("participant_connected")
    def on_participant_connected(participant):
        logger.info("participant connected: identity=%s name=%s", participant.identity, participant.name)

    @ctx.room.on("participant_disconnected")
    def on_participant_disconnected(participant):
        logger.info("participant disconnected: identity=%s", participant.identity)
        if not participant.identity.startswith("agent-"):
            logger.info("provider left — setting provider_left event")
            provider_left.set()

    # Connect first — ctx.room.metadata is only populated after connect in livekit-agents v1.x
    await ctx.connect(auto_subscribe=AutoSubscribe.AUDIO_ONLY)
    logger.info("agent connected to room, local identity=%s", ctx.room.local_participant.identity)

    # Parse and validate room metadata (must come after connect)
    raw_metadata = ctx.room.metadata or "{}"
    logger.info("room metadata raw: %s", raw_metadata)
    try:
        metadata = json.loads(raw_metadata)
    except json.JSONDecodeError as e:
        logger.error("failed to parse room metadata: %s", e)
        return

    encounter_id = metadata.get("encounter_id", "")
    patient_id   = metadata.get("patient_id", "")
    provider_id  = metadata.get("provider_id", "")
    webhook_url  = metadata.get("oystehr_webhook_url", "")
    signing_key  = metadata.get("signing_key", "")

    logger.info(
        "metadata parsed — encounter=%s patient=%s webhook=%s signing_key_present=%s",
        encounter_id, patient_id, webhook_url, bool(signing_key),
    )

    if not encounter_id or not webhook_url or not signing_key:
        logger.error("missing required metadata fields (encounter_id, oystehr_webhook_url, signing_key), aborting")
        return

    stt = deepgram.STT(model="nova-3")
    logger.info("deepgram STT initialized with model=nova-3")

    transcript_lines: list[str] = []
    track_tasks: list[asyncio.Task] = []

    async def transcribe_track(track: rtc.AudioTrack, participant_identity: str) -> None:
        logger.info("transcribe_track started for participant=%s track_sid=%s", participant_identity, track.sid)
        stt_stream = stt.stream()
        audio_stream = rtc.AudioStream(track)
        frame_count = 0

        async def push_audio():
            nonlocal frame_count
            async for frame_event in audio_stream:
                stt_stream.push_frame(frame_event.frame)
                frame_count += 1
                if frame_count % 100 == 0:
                    logger.info("audio frames pushed: %d (participant=%s)", frame_count, participant_identity)
            logger.info("audio stream ended for participant=%s, total frames=%d", participant_identity, frame_count)
            await stt_stream.aclose()

        async def receive_transcripts():
            event_count = 0
            async for event in stt_stream:
                event_count += 1
                logger.info("stt event #%d type=%s", event_count, event.type)
                if event.type == "final_transcript" and event.alternatives:
                    text = event.alternatives[0].text.strip()
                    logger.info("final transcript: %r", text)
                    if text:
                        transcript_lines.append(text)
                elif event.type == "interim_transcript" and event.alternatives:
                    text = event.alternatives[0].text.strip()
                    if text:
                        logger.info("interim: %r", text)
            logger.info("stt stream exhausted after %d events", event_count)

        await asyncio.gather(push_audio(), receive_transcripts())
        logger.info("transcribe_track complete for participant=%s", participant_identity)

    @ctx.room.on("track_subscribed")
    def on_track_subscribed(track, publication, participant):
        logger.info(
            "track_subscribed: kind=%s participant=%s track_sid=%s",
            track.kind, participant.identity, track.sid,
        )
        if track.kind == rtc.TrackKind.KIND_AUDIO:
            logger.info("starting transcription task for audio track participant=%s", participant.identity)
            task = asyncio.ensure_future(transcribe_track(track, participant.identity))
            track_tasks.append(task)
        else:
            logger.info("ignoring non-audio track kind=%s", track.kind)

    @ctx.room.on("track_unsubscribed")
    def on_track_unsubscribed(track, publication, participant):
        logger.info("track_unsubscribed: participant=%s track_sid=%s", participant.identity, track.sid)

    # Wait for the provider (non-agent) to leave — this is the signal to start post-processing.
    # We use participant_disconnected rather than room.disconnected because LiveKit closes the
    # room ~20s after the provider leaves (departure timeout), which cancels our entrypoint
    # before the pipeline can run. Triggering here lets us start well within that window.
    logger.info("waiting for provider to leave (timeout=3600s)...")
    try:
        await asyncio.wait_for(provider_left.wait(), timeout=3600)
    except asyncio.TimeoutError:
        logger.warning("session timed out after 1 hour")

    # Allow up to 5s for in-flight STT events after provider disconnects.
    # The audio stream only drains when the room closes (~20s), so we cancel remaining
    # tasks after the grace period rather than waiting for natural drain.
    logger.info("waiting up to 5s for transcription to drain...")
    if track_tasks:
        try:
            results = await asyncio.wait_for(
                asyncio.gather(*track_tasks, return_exceptions=True),
                timeout=5,
            )
            for i, r in enumerate(results):
                if isinstance(r, Exception) and not isinstance(r, asyncio.CancelledError):
                    logger.error("transcription task %d raised: %s", i, r)
        except asyncio.TimeoutError:
            logger.info("transcription drain timed out after 5s — proceeding with current transcript")
            for task in track_tasks:
                task.cancel()

    full_transcript = " ".join(transcript_lines)
    logger.info("full transcript (%d segments, %d chars): %r", len(transcript_lines), len(full_transcript), full_transcript[:200])

    logger.info("running pipeline...")
    try:
        pipeline_result = await run_pipeline(full_transcript)
        logger.info(
            "pipeline complete — conditions=%d medications=%d observations=%d soap_note=%s",
            len(pipeline_result.get("conditions", [])),
            len(pipeline_result.get("medications", [])),
            len(pipeline_result.get("observations", [])),
            bool(pipeline_result.get("soap_note")),
        )
    except Exception as exc:
        logger.error("pipeline failed: %s", exc, exc_info=True)
        pipeline_result = {}

    logger.info("posting to scribe webhook...")
    try:
        await post_scribe_results(webhook_url, signing_key, encounter_id, patient_id, pipeline_result)
    except Exception as exc:
        logger.error("post_scribe_results failed: %s", exc, exc_info=True)
    logger.info("=== entrypoint complete for encounter=%s ===", encounter_id)


if __name__ == "__main__":
    cli.run_app(WorkerOptions(entrypoint_fnc=entrypoint))
