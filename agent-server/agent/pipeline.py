"""
Single-stage LLM pipeline: transcript → Oystehr FHIR structures.

Produces a dict matching the ScribeWebhookPayload shape (minus encounter_id,
patient_id, hmac_signature) that the scribe-webhook zambda accepts:

{
  "soap_note": str,
  "conditions": [{"icd10_code": str, "display": str, "notes": str (opt)}],
  "medications": [{"name": str, "dose": str (opt), "frequency": str (opt), "route": str (opt)}],
  "observations": [{"display": str, "value": str, "loinc_code": str (opt)}],
}
All top-level keys are optional — only included when present in the transcript.
"""

import asyncio
import json
import logging
import os
from http import HTTPStatus

import httpx

logger = logging.getLogger(__name__)

GEMINI_MODEL = "models/gemini-2.5-flash"
GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"

SYSTEM_CONTEXT = (
    "You are an AI medical scribe assistant. "
    "Analyze clinical encounter transcripts and extract structured FHIR-compatible documentation. "
    "Be precise, use standard medical codes, and only document what was explicitly discussed. "
    "Always return valid JSON."
)


async def call_gemini(prompt: str, temperature: float = 0.0, max_retries: int = 3) -> str:
    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        logger.error("GEMINI_API_KEY is not set — cannot call Gemini")
        return ""
    url = f"{GEMINI_BASE_URL}/{GEMINI_MODEL}:generateContent?key={api_key}"
    payload = {
        "contents": [
            {"role": "user", "parts": [{"text": SYSTEM_CONTEXT}]},
            {"role": "model", "parts": [{"text": "Understood. I will analyze clinical transcripts and return valid JSON."}]},
            {"role": "user", "parts": [{"text": prompt}]},
        ],
        "generationConfig": {"temperature": temperature},
    }

    for attempt in range(max_retries):
        try:
            async with httpx.AsyncClient(timeout=120) as client:
                response = await client.post(url, json=payload, headers={"Content-Type": "application/json"})
            if response.status_code == HTTPStatus.OK:
                content = response.json()
                text = (
                    content.get("candidates", [{}])[0]
                    .get("content", {})
                    .get("parts", [{}])[0]
                    .get("text", "")
                )
                return text.strip()
            else:
                logger.warning("Gemini HTTP %s: %s", response.status_code, response.text[:200])
        except Exception as exc:
            logger.warning("Gemini call attempt %d failed: %s", attempt + 1, exc)
        if attempt < max_retries - 1:
            await asyncio.sleep(2 ** attempt)

    return ""


def extract_json(text: str) -> str:
    """Strip markdown code fences and return raw JSON string."""
    text = text.strip()
    if text.startswith("```"):
        lines = text.splitlines()
        lines = lines[1:] if lines[0].startswith("```") else lines
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()
    return text


async def run_pipeline(transcript: str) -> dict:
    """
    Analyze the transcript with Gemini and return an Oystehr scribe payload dict.
    Returns an empty dict if the transcript is empty or Gemini fails.
    """
    if not transcript.strip():
        logger.info("Empty transcript — skipping pipeline")
        return {}

    prompt = f"""You are an AI medical scribe. Analyze the clinical encounter transcript below and extract structured documentation for an EHR.

Transcript:
\"\"\"
{transcript}
\"\"\"

Return a single JSON object with these optional fields (only include a field if the transcript contains relevant data):

- "soap_note": string — a full SOAP note (Subjective, Objective, Assessment, Plan) summarizing the encounter
- "conditions": array of objects:
    {{ "icd10_code": string, "display": string, "notes": string (optional) }}
    Use standard ICD-10 codes (e.g. "J06.9" for acute upper respiratory infection)
- "medications": array of objects:
    {{ "name": string, "dose": string (opt), "frequency": string (opt), "route": string (opt) }}
- "observations": array of objects:
    {{ "display": string, "value": string, "loinc_code": string (opt) }}
    Use standard LOINC codes where known (e.g. "8480-6" for systolic BP, "29463-7" for body weight)

Return ONLY valid JSON. No markdown fences, no explanation."""

    raw = await call_gemini(prompt)
    try:
        data = json.loads(extract_json(raw))
        if isinstance(data, dict):
            logger.info(
                "pipeline extracted: conditions=%d medications=%d observations=%d soap_note=%s",
                len(data.get("conditions", [])),
                len(data.get("medications", [])),
                len(data.get("observations", [])),
                bool(data.get("soap_note")),
            )
            return data
    except (json.JSONDecodeError, ValueError) as exc:
        logger.warning("pipeline JSON parse failed: %s\nRaw: %s", exc, raw[:500])
    return {}
