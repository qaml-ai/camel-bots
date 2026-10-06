#!/usr/bin/env bash
# Reviewed persistent pilot installer, distinct from disposable 24h test helper.
# Run only on the exactly approved new Linux host. No cloud API grants/resources,
# packages, provider registration or secrets are created by this installer.
set -euo pipefail
[[ "$(uname -s)" == Linux && "$(id -u)" == 0 ]] || { echo 'Approved Linux root installer required.' >&2; exit 1; }
[[ "${CAMEL_PREVIEW_INSTALL_APPROVED:-}" == true ]] || { echo 'Explicit installation approval flag required.' >&2; exit 1; }
cd /opt/camel-bots
approval=/etc/camel-bots/pilot-approval.json
node --import tsx scripts/verify-preview-host.ts "$approval"
node --import tsx --input-type=module - "$approval" <<'JS'
import {readApproval,minimumCredentials} from './scripts/preview-config.ts';
import {privateFile} from './scripts/secure-aws-handoff.ts';
import {validateServiceConfig} from './scripts/preview-service-config.ts';
const a=readApproval(process.argv[2]);
validateServiceConfig(a,privateFile('/etc/camel-bots/web.env'),privateFile('/etc/camel-bots/runner.env'),JSON.parse(privateFile('/etc/camel-bots/allowances.json')));
for(const f of minimumCredentials(a))privateFile('/etc/camel-bots/'+f);
JS
if systemctl is-active --quiet camel-bots-web.service || systemctl is-active --quiet camel-bots-runner.service; then
  echo 'Stop and reconcile existing services before installation.' >&2; exit 1
fi
getent group camel-control >/dev/null || groupadd --system camel-control
id camel-runner >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin --gid camel-control camel-runner
id camel-web >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin --gid camel-control camel-web
usermod -aG docker camel-runner
[[ " $(id -nG camel-web) " != *" docker "* ]] || { echo 'Web identity must not have Docker access.' >&2; exit 1; }
install -d -m 0755 /var/lib/camel-bots-maintenance
# Mark BEFORE any mount/config changes. Automatic restarts stay fenced.
mkdir /var/lib/camel-bots-maintenance/.maintenance
node --import tsx scripts/preview-mounts.ts "$approval"
install -m 0644 deploy/camel-bots-{runner,web,pilot-expiry}.service /etc/systemd/system/
node --import tsx --input-type=module - "$approval" <<'JS'
import {readApproval,expiryTimer,mountPlan,minimumCredentials} from './scripts/preview-config.ts';
import {writeFileSync,mkdirSync} from 'node:fs';
const a=readApproval(process.argv[2]);
writeFileSync('/etc/systemd/system/camel-bots-pilot-expiry.timer',expiryTimer(a),{mode:0o644});
for(const name of ['web','runner']) {
  const d='/etc/systemd/system/camel-bots-'+name+'.service.d';mkdirSync(d,{recursive:true});
  const mounts=mountPlan(a).filter(m=>m.user==='camel-'+name).map(m=>m.target).join(' ');
  writeFileSync(d+'/pilot.conf',`[Unit]\nRequiresMountsFor=${mounts}\n[Service]\nEnvironment=MAINTENANCE_DIRECTORY=/var/lib/camel-bots-maintenance\n`,{mode:0o644});
  // The public pilot does not need the legacy owner-password TLS private key.
  if(name==='web')writeFileSync(d+'/credentials.conf','[Service]\nLoadCredential=\n'+(a.oidc.clientSecretRequired?'LoadCredential=oidc.secret:/etc/camel-bots/oidc.secret\n':''),{mode:0o644});
}
JS
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/camel-bots-{runner,web,pilot-expiry}.service /etc/systemd/system/camel-bots-pilot-expiry.timer
systemctl enable --now camel-bots-pilot-expiry.timer
printf '%s\n' 'Bounded mounts and expiry prepared; services remain stopped and fenced until activation/readiness review.'
