#!/usr/bin/env bash
# Local installer only. Requires the reviewed launch approval and private
# configuration. CAMEL_LAUNCH_STAGE_ONLY=true prepares stopped/fenced units
# before credentials arrive; neither path activates traffic or inference.
set -euo pipefail
[[ "$(uname -s)" == Linux && "$(id -u)" == 0 && "${CAMEL_LAUNCH_INSTALL_APPROVED:-}" == true ]] || { echo 'Approved Linux root launch installer required.' >&2; exit 1; }
cd /opt/camel-bots
node --import tsx --input-type=module <<'JS'
import {readLaunchApproval,launchCredentials} from './scripts/launch-config.ts';
import {verifyHost,metadata} from './scripts/verify-preview-host.ts';
import {validateLaunchServiceConfig} from './scripts/launch-service-config.ts';
import {privateFile} from './scripts/secure-aws-handoff.ts';
import {readDiscordPlatformApproval} from './server/discord-platform-rpc.ts';
import {discordPlatformDropIn} from './scripts/discord-platform-deployment.ts';
const a=readLaunchApproval('/etc/camel-bots/launch-approval.json');
const h=await metadata();verifyHost(a.host,h);if(h.vpcId!==a.infrastructure.vpcId)throw Error('Dedicated VPC differs from launch approval');
validateLaunchServiceConfig(a,privateFile('/etc/camel-bots/web.env'),privateFile('/etc/camel-bots/runner.env'),JSON.parse(privateFile('/etc/camel-bots/allowances.json')));
if(process.env.CAMEL_LAUNCH_STAGE_ONLY !== 'true')for(const name of ['web','runner'])for(const f of launchCredentials(name))privateFile('/etc/camel-bots/'+f);
if(process.env.CAMEL_DISCORD_PLATFORM_INSTALL_APPROVED === 'true'){
 const platform=readDiscordPlatformApproval('/etc/camel-bots/discord-platform-approval.json');discordPlatformDropIn('runner',platform,a);
 if(platform.byob && process.env.CAMEL_LAUNCH_STAGE_ONLY !== 'true' && !/^[a-f0-9]{64}$/.test(privateFile('/etc/camel-bots/discord-vault.key').trim()))throw Error('Approved private vault key required');
}
JS
[[ ! -e /etc/systemd/system/camel-bots-pilot-expiry.timer ]] || { echo "Reconcile the historical preview expiry before configuring an ongoing service." >&2; exit 1; }
for service in web runner source; do
  if systemctl is-active --quiet "camel-bots-$service.service"; then echo 'Stop and reconcile existing services first.' >&2; exit 1; fi
done
getent group camel-control >/dev/null || groupadd --system camel-control
getent group camel-source >/dev/null || groupadd --system camel-source
id camel-source >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin --gid camel-source camel-source
id camel-runner >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin --gid camel-control camel-runner
id camel-web >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin --gid camel-control camel-web
usermod -aG docker camel-runner
install -d -m 0700 -o camel-runner -g camel-control /var/lib/camel-bots-runner /var/lib/camel-bots-runner/slots /var/lib/camel-bots-runner/tenants
[[ " $(id -nG camel-web) " != *" docker "* && " $(id -nG camel-source) " != *" docker "* ]] || { echo 'Web/source identities must not have Docker access.' >&2; exit 1; }
install -d -m 0755 /var/lib/camel-bots-maintenance
mkdir -p /var/lib/camel-bots-maintenance/.maintenance
node --import tsx --input-type=module <<'JS'
import {readLaunchApproval,launchCredentials} from './scripts/launch-config.ts';
import {sourceMount,slotMounts} from './scripts/launch-service-config.ts';
import {prepareMounts} from './scripts/preview-mounts.ts';
import {readDiscordPlatformApproval} from './server/discord-platform-rpc.ts';
import {discordPlatformDropIn} from './scripts/discord-platform-deployment.ts';
import {mountPlan} from './scripts/preview-config.ts';
import {writeFileSync,mkdirSync} from 'node:fs';
const a=readLaunchApproval('/etc/camel-bots/launch-approval.json');
prepareMounts(a.host,undefined,[sourceMount(),...slotMounts(a)]);
const platform=process.env.CAMEL_DISCORD_PLATFORM_INSTALL_APPROVED === 'true'?readDiscordPlatformApproval('/etc/camel-bots/discord-platform-approval.json'):undefined;
for(const name of ['web','runner']){
 const d='/etc/systemd/system/camel-bots-'+name+'.service.d';mkdirSync(d,{recursive:true});
 const mounts=[...mountPlan(a.host),...slotMounts(a)].filter(m=>m.user==='camel-'+name).map(m=>m.target).join(' ');
 writeFileSync(d+'/launch.conf',`[Unit]\nRequiresMountsFor=${mounts}\n${name==='web'?'Requires=camel-bots-source.service\nAfter=camel-bots-source.service\n':''}[Service]\n${name==='web'?'SupplementaryGroups=camel-source\n':''}Environment=PRODUCT_MODE=launch\nEnvironment=MAINTENANCE_DIRECTORY=/var/lib/camel-bots-maintenance\nEnvironment=APP_LAUNCH_APPROVAL=/run/credentials/camel-bots-${name}.service/launch.json\nLoadCredential=\nLoadCredential=launch.json:/etc/camel-bots/launch-approval.json\n${name==='runner'?'LoadCredential=allowances.json:/etc/camel-bots/allowances.json\n':''}${launchCredentials(name).map(f=>'LoadCredential='+f+':/etc/camel-bots/'+f+'\n').join('')}${platform?discordPlatformDropIn(name,platform,a):''}`,{mode:0o644});
}
const d='/etc/systemd/system/camel-bots-source.service.d';mkdirSync(d,{recursive:true});writeFileSync(d+'/mount.conf','[Unit]\nRequiresMountsFor=/var/lib/camel-bots-source\n',{mode:0o644});
JS
install -m 0644 deploy/camel-bots-{web,runner,source}.service /etc/systemd/system/
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/camel-bots-{web,runner,source}.service
printf '%s\n' 'Launch services configured but stopped and fenced; actual Linux validation and activation approval remain required.'
