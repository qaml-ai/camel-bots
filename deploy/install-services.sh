#!/usr/bin/env bash
# Run only on the approved disposable host after native isolation tests pass.
# No AWS provisioning, package installation, credentials or service start here.
set -euo pipefail
[[ "$(uname -s)" == Linux && "$(id -u)" == 0 ]] || { echo 'Approved Linux root installer required.' >&2; exit 1; }
[[ "${CAMEL_PREVIEW_INSTALL_APPROVED:-}" == true ]] || { echo 'Explicit installation approval flag required.' >&2; exit 1; }
cd /opt/camel-bots
/usr/bin/node --import tsx - <<'JS'
const {Approval, privateFile}=await import('./scripts/secure-aws-handoff.ts');
const a=Approval.parse(JSON.parse(privateFile('/etc/camel-bots/approval.json')));
if(Date.parse(a.expiresAt)<=Date.now()||Date.parse(a.expiresAt)>Date.now()+86400000)throw Error('Approved 24h deadline required');
for(const p of ['/etc/camel-bots/web.env','/etc/camel-bots/runner.env','/etc/camel-bots/allowances.json','/etc/camel-bots/web.key'])privateFile(p);
JS
getent group camel-control >/dev/null || groupadd --system camel-control
id camel-runner >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin --gid camel-control camel-runner
id camel-web >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin --gid camel-control camel-web
usermod -aG docker camel-runner
# Fail if the web identity was granted Docker membership externally.
if [[ " $(id -nG camel-web) " == *" docker "* ]]; then echo 'Web identity must not have Docker access.' >&2; exit 1; fi
chown -R root:root /opt/camel-bots
install -m 0644 deploy/camel-bots-runner.service /etc/systemd/system/camel-bots-runner.service
install -m 0644 deploy/camel-bots-web.service /etc/systemd/system/camel-bots-web.service
install -m 0644 deploy/camel-bots-expiry.service /etc/systemd/system/camel-bots-expiry.service
/usr/bin/node - <<'JS'
const fs=require('fs');const a=JSON.parse(fs.readFileSync('/etc/camel-bots/approval.json','utf8'));
const deadline=new Date(a.expiresAt).toISOString().replace('T',' ').replace(/\.\d{3}Z$/,' UTC');
fs.writeFileSync('/etc/systemd/system/camel-bots-expiry.timer',`[Unit]\nDescription=Approved Camel Bots hard expiry\n[Timer]\nOnCalendar=${deadline}\nPersistent=true\nUnit=camel-bots-expiry.service\n[Install]\nWantedBy=timers.target\n`,{mode:0o644});
JS
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/camel-bots-{runner,web,expiry}.service /etc/systemd/system/camel-bots-expiry.timer
# Arm/verify expiry BEFORE explicitly starting product services. Host must have
# InstanceInitiatedShutdownBehavior=terminate and encrypted root DeleteOnTermination.
systemctl enable --now camel-bots-expiry.timer
systemctl list-timers camel-bots-expiry.timer --no-pager
printf '%s\n' 'Units installed, expiry armed; product services remain stopped pending readiness review.'
