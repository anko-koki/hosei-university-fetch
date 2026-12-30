#!/usr/bin/env bash
set -euo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="/opt/hoppii-vpn-helper"
ENV_DIR="/etc/hoppii-vpn-helper"
STATE_DIR="/var/lib/hoppii-vpn-helper"
SERVICE_PATH="/etc/systemd/system/hoppii-vpn-helper.service"
CLI_PATH="/usr/local/bin/hoppii-vpn-helper"
PYTHON_BIN="${VPN_HELPER_INSTALL_PYTHON:-/usr/bin/python3}"

if [[ ! -x "${PYTHON_BIN}" ]]; then
  echo "Python 3.11+ is required, but ${PYTHON_BIN} is missing or not executable (set VPN_HELPER_INSTALL_PYTHON to override)." >&2
  exit 1
fi
if ! "${PYTHON_BIN}" -I -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)'; then
  echo "Python 3.11+ is required; ${PYTHON_BIN} is older than 3.11 or unusable." >&2
  exit 1
fi

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run as root (e.g. sudo $0)" >&2
  exit 1
fi

verify_root_paths() {
  "${PYTHON_BIN}" -IS - "$@" <<'PY'
import os
import stat
import sys
from pathlib import Path

checked = set()

def check(path):
    if path in checked:
        return
    if path != path.parent:
        check(path.parent)
    info = path.lstat()
    if info.st_uid != 0:
        raise SystemExit(f"Non-root owner: {path}")
    checked.add(path)
    if path.is_symlink():
        check(path.parent / os.readlink(path))
    elif stat.S_IMODE(info.st_mode) & 0o022:
        raise SystemExit(f"Writable by group or others: {path}")

for arg in sys.argv[1:]:
    tree = arg.endswith("/")
    path = Path(arg)
    check(path)
    if tree:
        for directory, dirs, files in os.walk(path):
            for entry in dirs + files:
                check(Path(directory) / entry)
PY
}

verify_root_paths /opt /etc /var/lib /etc/systemd/system /usr/local/bin "${PYTHON_BIN}"
for path in "${INSTALL_DIR}" "${ENV_DIR}" "${STATE_DIR}"; do
  if [[ -e "${path}" || -L "${path}" ]]; then
    verify_root_paths "${path}"
    [[ ! -L "${path}" ]]
  fi
done
install -d -o root -g root -m 0755 "${INSTALL_DIR}"
install -d -o root -g root -m 0750 "${ENV_DIR}"
install -d -o root -g root -m 0700 "${STATE_DIR}"
if [[ -e "${ENV_DIR}/env" || -L "${ENV_DIR}/env" ]]; then
  verify_root_paths "${ENV_DIR}/env"
  [[ -f "${ENV_DIR}/env" && ! -L "${ENV_DIR}/env" ]]
  chown root:root "${ENV_DIR}/env"
  chmod 0600 "${ENV_DIR}/env"
else
  install -o root -g root -m 0600 "${SCRIPT_DIR}/systemd/env.example" "${ENV_DIR}/env"
fi

service_active=0
if systemctl is-active --quiet hoppii-vpn-helper.service 2>/dev/null; then
  service_active=1
fi
active_service_pid=""
if [[ "${service_active}" -eq 1 ]]; then
  active_service_pid="$(systemctl show -p MainPID --value hoppii-vpn-helper.service 2>/dev/null || true)"
fi

env_ready=0
env_check_args=("${ENV_DIR}/env")
if [[ "${service_active}" -eq 1 ]]; then
  env_check_args+=(--service-active)
  env_check_args+=(--active-service-pid "${active_service_pid}")
fi
if env_check_output="$(
  "${PYTHON_BIN}" -I "${SCRIPT_DIR}/hoppii_vpn_helper/install_env.py" check "${env_check_args[@]}" 2>&1
)"; then
  env_ready=1
fi
if [[ -n "${env_check_output}" ]]; then
  printf '%s\n' "${env_check_output}" >&2
fi
socket_group="$(
  "${PYTHON_BIN}" -I "${SCRIPT_DIR}/hoppii_vpn_helper/install_env.py" get "${ENV_DIR}/env" VPN_HELPER_SOCKET_GROUP 2>/dev/null || true
)"
if [[ -z "${socket_group}" ]]; then
  echo "WARNING: VPN_HELPER_SOCKET_GROUP is unset in ${ENV_DIR}/env; the helper socket will be root:root 0660 and non-root clients (such as the non-root user running university-fetch) cannot connect until VPN_HELPER_SOCKET_GROUP is configured." >&2
fi

# Build privately from the validated Python and a published SDK, then install.
stage="$(mktemp -d "${INSTALL_DIR}/.install.XXXXXXXX")"
trap 'rm -rf -- "${stage}"' EXIT
"${PYTHON_BIN}" -I -m venv --copies "${stage}/venv"
"${stage}/venv/bin/python" -I -m pip --isolated --disable-pip-version-check \
  install --no-cache-dir 'oci==2.194.0'
site_packages="$("${stage}/venv/bin/python" -I -c 'import sysconfig; print(sysconfig.get_path("purelib"))')"
printf '%s\n' "${INSTALL_DIR}" > "${site_packages}/hoppii-vpn-helper.pth"
install -d -m 0755 "${stage}/hoppii_vpn_helper"
install -m 0644 "${SCRIPT_DIR}"/hoppii_vpn_helper/*.py "${stage}/hoppii_vpn_helper/"
verify_root_paths "${stage}/venv/" "${stage}/hoppii_vpn_helper/"

if [[ "${env_ready}" -eq 1 ]] && [[ "$(systemctl show -p LoadState --value hoppii-vpn-helper.service)" != "not-found" ]]; then
  systemctl stop hoppii-vpn-helper.service
fi
rm -rf -- "${INSTALL_DIR}/venv" "${INSTALL_DIR}/hoppii_vpn_helper"
mv -- "${stage}/venv" "${stage}/hoppii_vpn_helper" "${INSTALL_DIR}/"
cat > "${stage}/cli" <<'CLI'
#!/bin/sh
exec /opt/hoppii-vpn-helper/venv/bin/python -IB -m hoppii_vpn_helper "$@"
CLI
install -o root -g root -m 0755 "${stage}/cli" "${CLI_PATH}"
install -o root -g root -m 0644 "${SCRIPT_DIR}/systemd/hoppii-vpn-helper.service" "${SERVICE_PATH}"
stdlib="$("${PYTHON_BIN}" -IS -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')"
verify_root_paths "${INSTALL_DIR}/venv/" "${INSTALL_DIR}/hoppii_vpn_helper/" "${stdlib}/" \
  "${SERVICE_PATH}" "${ENV_DIR}/env" "${CLI_PATH}" "${STATE_DIR}/" \
  /usr/bin/openfortivpn /usr/sbin/pppd /usr/sbin/ip /etc/ppp/
"${INSTALL_DIR}/venv/bin/python" -IB -c 'import oci, hoppii_vpn_helper'
systemctl daemon-reload
if [[ "${env_ready}" -eq 1 ]]; then
  systemctl enable hoppii-vpn-helper.service
  systemctl restart hoppii-vpn-helper.service
  systemctl status --no-pager hoppii-vpn-helper.service
else
  cat >&2 <<EOF
VPN helper code and systemd unit were installed, but the service was NOT enabled or started
because ${ENV_DIR}/env is missing required settings or contains invalid values.
Edit ${ENV_DIR}/env and set VPN_HELPER_USERNAME plus OCI_VPN_SECRET_OCID (or both
OCI_VAULT_ID and OCI_VPN_SECRET_NAME).
EOF
  if [[ "${service_active}" -eq 1 ]]; then
    cat >&2 <<EOF
WARNING: hoppii-vpn-helper.service is already active and is still running the previously
installed helper process and environment. The newly installed code will not take effect
until the service is restarted.
After updating ${ENV_DIR}/env, run:
  sudo systemctl enable hoppii-vpn-helper.service && sudo systemctl restart hoppii-vpn-helper.service
EOF
  else
    cat >&2 <<EOF
After updating ${ENV_DIR}/env, start it with:
  sudo systemctl enable --now hoppii-vpn-helper.service
EOF
  fi
fi
