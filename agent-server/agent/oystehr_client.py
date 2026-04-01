import hashlib
import hmac
import json
import logging
import os
import time

import httpx

logger = logging.getLogger(__name__)

_token_cache: dict = {"token": None, "expires_at": 0.0}


async def get_m2m_token() -> str:
    """Fetch (or return cached) an Oystehr M2M Bearer token via Auth0 client_credentials."""
    now = time.time()
    if _token_cache["token"] and now < _token_cache["expires_at"] - 60:
        return _token_cache["token"]

    client_id = os.environ["OYSTEHR_CLIENT_ID"]
    client_secret = os.environ["OYSTEHR_CLIENT_SECRET"]
    async with httpx.AsyncClient(timeout=15) as client:
        resp = await client.post(
            "https://auth.zapehr.com/oauth/token",
            json={
                "grant_type": "client_credentials",
                "client_id": client_id,
                "client_secret": client_secret,
                "audience": "https://api.zapehr.com",
            },
            headers={"Content-Type": "application/json"},
        )
        resp.raise_for_status()
        data = resp.json()

    token = data["access_token"]
    expires_in = data.get("expires_in", 3600)
    _token_cache["token"] = token
    _token_cache["expires_at"] = now + expires_in
    logger.info("fetched new M2M token (expires_in=%ds)", expires_in)
    return token


async def post_scribe_results(
    webhook_url: str,
    signing_key: str,
    encounter_id: str,
    patient_id: str,
    pipeline_result: dict,
) -> None:
    """
    HMAC-sign the scribe payload and POST it to the Oystehr scribe-webhook zambda.

    The zambda handles all Oystehr FHIR writes — this function only constructs
    the payload, signs it, and authenticates via M2M Bearer token.

    The HMAC is computed over the JSON body *without* hmac_signature, matching
    the verification logic in scribe-webhook/index.ts. Key order must match
    TypeScript's JSON.stringify output; Python 3.7+ json.dumps preserves insertion
    order so we build the dict explicitly.
    """
    payload: dict = {
        "encounter_id": encounter_id,
        "patient_id": patient_id,
    }
    if pipeline_result.get("conditions"):
        payload["conditions"] = pipeline_result["conditions"]
    if pipeline_result.get("medications"):
        payload["medications"] = pipeline_result["medications"]
    if pipeline_result.get("observations"):
        payload["observations"] = pipeline_result["observations"]
    if pipeline_result.get("soap_note"):
        payload["soap_note"] = pipeline_result["soap_note"]

    # Sign with compact separators to match JavaScript's JSON.stringify (no spaces).
    payload_str = json.dumps(payload, separators=(',', ':'))
    sig = hmac.new(signing_key.encode(), payload_str.encode(), hashlib.sha256).hexdigest()
    payload["hmac_signature"] = sig

    logger.info(
        "posting scribe results to %s (conditions=%d medications=%d observations=%d soap_note=%s)",
        webhook_url,
        len(payload.get("conditions", [])),
        len(payload.get("medications", [])),
        len(payload.get("observations", [])),
        bool(payload.get("soap_note")),
    )
    try:
        token = await get_m2m_token()
        async with httpx.AsyncClient(timeout=30) as client:
            r = await client.post(
                webhook_url,
                json=payload,
                headers={"Authorization": f"Bearer {token}"},
            )
        logger.info("scribe webhook response: %s", r.status_code)
        if r.status_code >= 400:
            logger.warning("scribe webhook error body: %s", r.text[:500])
    except Exception as exc:
        logger.warning("post_scribe_results failed: %s", exc)
