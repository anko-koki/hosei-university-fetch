#!/usr/bin/env python3
"""Fetch a single secret value from OCI Vault using Instance Principal auth.

Reads JSON parameters from stdin:
  {"secret_ocid": "..."}
or:
  {"vault_id": "...", "secret_name": "..."}

Writes the decoded UTF-8 secret value (without trailing CR/LF) to stdout.
Never reads plaintext fallback files, never logs or prints secrets in errors.
"""

from __future__ import annotations

import base64
import json
import sys


def fail(code: str, message: str) -> None:
    sys.stderr.write(json.dumps({"code": code, "message": message}) + "\n")
    raise SystemExit(1)


def main() -> None:
    try:
        raw_input = sys.stdin.read()
        params = json.loads(raw_input) if raw_input.strip() else {}
    except Exception:
        fail("INVALID_REQUEST", "Invalid JSON input for OCI Vault secret lookup.")

    if not isinstance(params, dict):
        fail("INVALID_REQUEST", "OCI Vault secret lookup input must be a JSON object.")

    secret_ocid = str(params.get("secret_ocid") or "").strip()
    vault_id = str(params.get("vault_id") or "").strip()
    secret_name = str(params.get("secret_name") or "").strip()

    has_ocid = bool(secret_ocid)
    has_name_and_vault = bool(vault_id and secret_name)
    if not has_ocid and not has_name_and_vault:
        fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "credential-not-configured: OCI Vault secret is not configured "
            "(set secret_ocid or both vault_id and secret_name).",
        )

    try:
        import oci  # type: ignore[import-not-found]
    except ImportError:
        fail(
            "CREDENTIAL_FETCH_FAILED",
            "OCI Python SDK is not installed in the configured Python environment.",
        )

    try:
        signer = oci.auth.signers.InstancePrincipalsSecurityTokenSigner()
        client = oci.secrets.SecretsClient({}, signer=signer)
        if has_ocid:
            response = client.get_secret_bundle(secret_id=secret_ocid)
        else:
            response = client.get_secret_bundle_by_name(
                secret_name=secret_name,
                vault_id=vault_id,
            )
    except Exception as exc:
        service_status = getattr(exc, "status", None)
        service_code = str(getattr(exc, "code", "") or "")
        if service_status == 404 or service_code in {
            "NotFound",
            "NotAuthorizedOrNotFound",
        }:
            fail(
                "CREDENTIAL_NOT_CONFIGURED",
                "credential-not-configured: secret was not found or is not accessible in OCI Vault.",
            )
        fail(
            "CREDENTIAL_FETCH_FAILED",
            f"OCI Vault credential retrieval failed ({type(exc).__name__}).",
        )

    bundle = getattr(response, "data", None)
    content_obj = getattr(bundle, "secret_bundle_content", None)
    encoded = getattr(content_obj, "content", None)
    if not isinstance(encoded, str) or not encoded:
        fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "credential-not-configured: OCI Vault secret bundle is empty.",
        )

    try:
        decoded = base64.b64decode(encoded).decode("utf-8").rstrip("\r\n")
    except Exception:
        fail(
            "CREDENTIAL_FETCH_FAILED",
            "OCI Vault secret bundle could not be decoded as UTF-8 base64.",
        )

    if not decoded:
        fail(
            "CREDENTIAL_NOT_CONFIGURED",
            "credential-not-configured: OCI Vault secret value is empty.",
        )

    sys.stdout.write(decoded)
    sys.stdout.flush()


if __name__ == "__main__":
    main()
