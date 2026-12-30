"""Abstracted VPN credential provider backed by OCI Vault + Instance Principal.

No plaintext file fallback is permitted. If the secret is not configured or not
found in OCI Vault, raises CredentialNotConfiguredError with a clear
`credential-not-configured` error message.
"""

from __future__ import annotations

import base64
import json
import os
import sys
from pathlib import Path
from typing import Callable

from .config import (
    HelperConfig,
    oci_selectors_configured,
    oci_selectors_have_placeholder,
    oci_selectors_missing_error,
    resolve_effective_oci_selectors,
)
from .process import capture


class CredentialError(Exception):
    """Base error for VPN credential retrieval."""

    code: str = "CREDENTIAL_ERROR"


class CredentialNotConfiguredError(CredentialError):
    """Raised when no VPN secret is configured or present in OCI Vault."""

    code: str = "CREDENTIAL_NOT_CONFIGURED"


class CredentialFetchError(CredentialError):
    """Raised when OCI Vault lookup fails due to an unexpected runtime error."""

    code: str = "CREDENTIAL_FETCH_FAILED"


CredentialProvider = Callable[[HelperConfig], str]


def _effective_oci_selectors(
    config: HelperConfig,
) -> tuple[str | None, str | None, str | None, bool]:
    raw = (config.oci_secret_ocid, config.oci_vault_id, config.oci_secret_name)
    secret_ocid, vault_id, secret_name = resolve_effective_oci_selectors(*raw)
    return (
        secret_ocid,
        vault_id,
        secret_name,
        oci_selectors_have_placeholder(*raw),
    )


def _credential_not_configured_error(config: HelperConfig) -> CredentialNotConfiguredError:
    message = oci_selectors_missing_error(
        config.oci_secret_ocid,
        config.oci_vault_id,
        config.oci_secret_name,
    )
    return CredentialNotConfiguredError(
        f"credential-not-configured: {message}"
    )


def fetch_password_from_oci_vault(config: HelperConfig) -> str:
    """Fetch the VPN password from OCI Vault using Instance Principal auth.

    Supports either:
      - `config.oci_secret_ocid` (OCI_VPN_SECRET_OCID), or
      - `config.oci_vault_id` + `config.oci_secret_name` (OCI_VAULT_ID + OCI_VPN_SECRET_NAME).

    Placeholder values are ignored so a placeholder OCI_VPN_SECRET_OCID never
    shadows a valid vault/name pair. Never reads plaintext files, never logs or
    exposes the password in errors.
    """
    secret_ocid, vault_id, secret_name, _has_placeholder = _effective_oci_selectors(config)
    if not oci_selectors_configured((secret_ocid, vault_id, secret_name)):
        raise _credential_not_configured_error(config)

    try:
        import oci  # type: ignore[import-not-found]
    except ImportError as exc:
        raise CredentialFetchError(
            "OCI Python SDK is not installed in the helper Python environment."
        ) from exc

    try:
        signer = oci.auth.signers.InstancePrincipalsSecurityTokenSigner()
        client = oci.secrets.SecretsClient({}, signer=signer)
        if secret_ocid:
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
            raise CredentialNotConfiguredError(
                "credential-not-configured: VPN secret was not found or is not accessible in OCI Vault."
            ) from exc
        raise CredentialFetchError(
            f"OCI Vault credential retrieval failed ({type(exc).__name__})."
        ) from exc

    bundle = getattr(response, "data", None)
    content_obj = getattr(bundle, "secret_bundle_content", None)
    encoded = getattr(content_obj, "content", None)
    if not isinstance(encoded, str) or not encoded:
        raise CredentialNotConfiguredError(
            "credential-not-configured: OCI Vault secret bundle is empty."
        )

    try:
        decoded = base64.b64decode(encoded, validate=True).decode("utf-8")
    except Exception as exc:
        raise CredentialFetchError(
            "OCI Vault secret bundle could not be decoded as UTF-8 base64."
        ) from exc

    return validate_password(decoded)


def get_vpn_password(
    config: HelperConfig,
    provider: CredentialProvider | None = None,
) -> str:
    """Retrieve the VPN password through the configured credential provider."""
    fn = provider or fetch_password_from_oci_vault
    return validate_password(fn(config))


def validate_password(password: str) -> str:
    if not isinstance(password, str) or not password:
        raise CredentialNotConfiguredError(
            "credential-not-configured: credential provider returned an empty password."
        )
    if any(char in password for char in "\r\n\0"):
        raise CredentialFetchError("VPN password contains a line break or NUL.")
    return password


def _worker() -> None:
    """Isolate the synchronous OCI SDK so cancellation can kill the lookup."""
    try:
        config = HelperConfig.from_credential_env()
        result = {"password": get_vpn_password(config)}
    except ValueError as exc:
        result = {
            "code": CredentialNotConfiguredError.code,
            "message": f"credential-not-configured: {exc}",
        }
    except CredentialError as exc:
        result = {"code": exc.code, "message": str(exc)}
    json.dump(result, sys.stdout)


async def get_vault_password(config: HelperConfig) -> str:
    secret_ocid, vault_id, secret_name, _has_placeholder = _effective_oci_selectors(config)
    if not oci_selectors_configured((secret_ocid, vault_id, secret_name)):
        raise _credential_not_configured_error(config)
    module_path = str(Path(__file__).resolve().parents[1])
    worker_env = dict(os.environ)
    worker_env.pop("VPN_HELPER_USERNAME", None)
    worker_env.update({
        "OCI_VPN_SECRET_OCID": secret_ocid or "",
        "OCI_VAULT_ID": vault_id or "",
        "OCI_VPN_SECRET_NAME": secret_name or "",
    })
    rc, stdout, _ = await capture(
        sys.executable, "-I", "-B", "-c",
        "import sys; sys.path.insert(0, sys.argv[1]); "
        "from hoppii_vpn_helper.credentials import _worker; _worker()",
        module_path, timeout=config.start_seconds,
        env=worker_env,
    )
    if rc:
        raise CredentialFetchError("OCI Vault credential worker exited unsuccessfully.")
    try:
        result = json.loads(stdout)
    except (ValueError, UnicodeError):
        raise CredentialFetchError("Invalid response from OCI Vault credential worker.") from None
    if result.get("code") == CredentialNotConfiguredError.code:
        raise CredentialNotConfiguredError(result["message"])
    if result.get("code") == CredentialFetchError.code:
        raise CredentialFetchError(result["message"])
    return validate_password(result.get("password"))
