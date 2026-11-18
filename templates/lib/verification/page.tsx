import { Page, Section, Text, Stat, Progress, Chart, Tabs, Tab, Table, List, Form, Field, Button, Person, Tag, Window, Message, bot } from "@camel/ui";

export default (
  <Page title="Verification" access="guildAdmin" refresh="live" order={20}>
    <Section tone="warning" when={bot.data("verification_overview").setup_line}>
      <Text>{bot.data("verification_overview").setup_line}</Text>
    </Section>
    <Section title="Raid mode is on" tone="danger" when={bot.data("verification_overview").raid}>
      <Text>{bot.data("verification_overview").raid.started_line}</Text>
      <Text>{bot.data("verification_overview").raid.mode_line}</Text>
      <Text>{bot.data("verification_overview").raid.ends_line}</Text>
      <Text size="sm" tone="muted">If these are real people, end it and set a higher Raid mode at, in Settings.</Text>
      <Button action={bot.method("verification_act")} args={{ action: "raid_end" }} label="End raid mode"
        confirm="This ends raid mode for every module of the bot.">
        <Text title>End raid mode?</Text>
        <Text>Checks go back to normal. Anyone waiting for staff stays in Waiting.</Text>
      </Button>
      <Button action={bot.method("verification_act")} args={{ action: "raid_keep" }} label="Keep it on for 2 hours"
        confirm="This keeps raid mode on for every module of the bot." submit="Keep it on">
        <Text title>Keep raid mode on for 2 hours?</Text>
      </Button>
      <Button action={bot.method("verification_act")} args={{ action: "deny_all", before: bot.data("verification_overview").newest_wait_at }}
        label={bot.data("verification_overview").raid.deny_all_label} tone="danger" when={bot.data("verification_overview").raid.deny_all_label}
        confirm="This turns away everyone waiting." submit="Turn them away">
        <Text title>{bot.data("verification_overview").deny_all_title}</Text>
        <Text>{bot.data("verification_overview").deny_all_line}</Text>
        <Text size="sm" tone="muted">Nobody is removed from the server. Staff can let any of them try again with Reset, in Turned away.</Text>
      </Button>
    </Section>

    <Section title="Needs fixing" when={bot.data("verification_overview").problems}>
      <List of={bot.data("verification_overview").problems}>
        {(row) => (
          <Section>
            <Text tone="warning">{row.text}</Text>
            <Text size="sm" format="channel" when={row.channel}>{row.channel}</Text>
            <Text size="sm" tone="muted" format="relative">{row.at}</Text>
          </Section>
        )}
      </List>
    </Section>

    <Section columns={4}>
      <Stat label="Waiting for staff" value={bot.data("verification_overview").waiting} format="number" hint={bot.data("verification_overview").oldest_line} />
      <Stat label="Got in, 24 hours" value={bot.data("verification_overview").passed} format="number" />
      <Stat label="Didn't finish, 24 hours" value={bot.data("verification_overview").unfinished} format="number" />
      <Stat label="Missed the check, 24 hours" value={bot.data("verification_overview").missed} format="number" />
    </Section>

    <Section when={bot.data("verification_overview").quiet}>
      <Progress label="New accounts verifying, last 2 minutes" value={bot.data("verification_overview").quiet.young}
        max={bot.data("verification_overview").quiet.raid_at} hint={bot.data("verification_overview").quiet.hint_line}
        when={bot.data("verification_overview").quiet.raid_at} />
      <Text size="sm" tone="muted" when={bot.data("verification_overview").quiet.manual_line}>{bot.data("verification_overview").quiet.manual_line}</Text>
      <Button action={bot.method("verification_act")} args={{ action: "raid_on" }} label="Turn on raid mode"
        when={bot.data("verification_overview").quiet.can_start} confirm="Raid mode is for every module of the bot." submit="Turn it on">
        <Text title>Turn on raid mode?</Text>
        <Text>{bot.data("verification_overview").quiet.start_line}</Text>
        <Field name="verification_raidFor" label="For how long" type="duration" min={300000} max={86400000} required
          default={bot.data("verification_overview").settings.verification_raidLasts} />
      </Button>
    </Section>

    <Tabs>
      <Tab title="Waiting" count={bot.data("verification_overview").waiting}>
        <Text tone="muted">Oldest first. Approve or deny each one.</Text>
        <Button action={bot.method("verification_act")} args={{ action: "deny_all", before: bot.data("verification_overview").newest_wait_at }}
          label={bot.data("verification_overview").deny_all_label} tone="danger" when={bot.data("verification_overview").deny_all_label}
          confirm="This turns away everyone waiting, not only the ones your search or Account age shows." submit="Turn them away">
          <Text title>{bot.data("verification_overview").deny_all_title}</Text>
          <Text>{bot.data("verification_overview").deny_all_line}</Text>
          <Text size="sm" tone="muted">Nobody is removed from the server. Staff can let any of them try again with Reset, in Turned away.</Text>
        </Button>
        <List of={bot.data("verification_people", { view: "waiting" }).rows} paged limit={10} opens="person" search="Search by name or ID"
          filters={[{ name: "age", label: "Account age", choices: [
            { label: "Any age", value: "any" }, { label: "Under a day", value: "day" }, { label: "Under 7 days", value: "week" },
            { label: "Under 30 days", value: "month" }, { label: "30 days or older", value: "older" }] }]}
          empty="Nobody waiting here. People the checks send to staff show up here, and staff without Manage Server see them in Discord.">
          {(row) => (
            <Section>
              <Person name={row.name} avatar={row.avatar} time={row.at} />
              <Tag text={row.tag} tone={row.tone} when={row.tag} />
              <Text size="sm" tone="muted">{row.account_line}</Text>
              <Text size="sm" tone="muted" when={row.denied_line}>{row.denied_line}</Text>
              <Text size="sm" tone="muted" when={row.why_line}>{row.why_line}</Text>
              <Text quote when={row.answer}>{row.answer}</Text>
              <Text size="sm" tone="muted" when={row.signals_line}>{row.signals_line}</Text>
              <Text size="sm" tone="muted" when={row.roblox_line}>{row.roblox_line}</Text>
              <Button action={bot.method("verification_act")} args={{ action: "approve", member: row.user_id }} label="Approve" when={row.can_approve} />
              <Button action={bot.method("verification_act")} args={{ action: "deny", member: row.user_id }} label="Deny" tone="danger" when={row.can_deny}
                confirm="They see your reason the next time they press Verify.">
                <Text title>Turn {row.name} away?</Text>
                <Field name="reason" label="Reason (they'll see it)" type="text" multiline max={200} hint="Without one, they're told staff couldn't let them in." />
                <Field name="remove" label="Also remove them from the server" type="boolean" when={row.can_kick} hint="Someone removed gets no ping." />
                <Text size="sm" tone="muted" when={row.remove_line}>{row.remove_line}</Text>
              </Button>
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Didn't finish">
        <Text tone="muted">People who pressed Verify and stopped part-way. Where they stopped is kept for a day.</Text>
        <Table of={bot.data("verification_people", { view: "unfinished" }).rows} paged limit={25} opens="person" search="Search by name or ID"
          filters={[
            { name: "since", label: "Pressed Verify", choices: [
              { label: "In the last 24 hours", value: "day" }, { label: "In the last 7 days", value: "week" },
              { label: "In the last 30 days", value: "month" }, { label: "In the last 90 days", value: "quarter" }] },
            { name: "step", label: "Stopped at", choices: "steps" },
          ]}
          columns={[
            { key: "name", label: "Member", avatar: "avatar" },
            { key: "step_name", label: "Stopped at" },
            { key: "at", label: "Pressed Verify", format: "relative" },
            { key: "account_age", label: "Account age" },
            { key: "misses", label: "Misses, 24 hours", format: "number" },
          ]}
          empty="Nobody stopped part-way in this time." />
        <Text size="sm" tone="muted" when={bot.data("verification_overview").never_line}>{bot.data("verification_overview").never_line}</Text>
      </Tab>

      <Tab title="Turned away">
        <Text tone="muted">Who staff turned away, or took verification from. They see the quoted reason when they press Verify. Reset lets them try again.</Text>
        <List of={bot.data("verification_people", { view: "turned" }).rows} paged limit={10} opens="person" search="Search by name or ID"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Turned away", value: "denied" }, { label: "Verification removed", value: "removed" }] }]}
          empty="Nobody here yet. People staff turn away or take verification from show up here, with a Reset button.">
          {(row) => (
            <Section>
              <Person name={row.name} avatar={row.avatar} time={row.at} />
              <Text size="sm" tone="muted">{row.by_line}</Text>
              <Text quote when={row.deny_reason}>{row.deny_reason}</Text>
              <Text size="sm" tone="muted" when={row.denials_line}>{row.denials_line}</Text>
              <Button action={bot.method("verification_act")} args={{ action: "reset", member: row.user_id }} label="Reset" when={row.can_reset}
                confirm="Their misses, breaks and any denial are cleared, so they can press Verify and try again.">
                <Text title>Reset {row.name}?</Text>
              </Button>
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Activity">
        <Text tone="muted">Everything people did in the last 30 days, newest first.</Text>
        <Chart of={bot.data("verification_overview").days} kind="bar" x="day" y={["passed", "missed", "waited"]} stacked when={bot.data("verification_overview").active}
          names={{ passed: "Got in", missed: "Missed", waited: "Waited for staff" }} label="Got in, missed and waited, each day for 14 days" />
        <Table of={bot.data("verification_people", { view: "activity" }).rows} paged limit={25} opens="person" search="Search by name or ID"
          filters={[
            { name: "what", label: "What", choices: "whats" },
            { name: "when", label: "When", choices: [
              { label: "Last 30 days", value: "month" }, { label: "Last 7 days", value: "week" }, { label: "Last 24 hours", value: "day" }] },
          ]}
          columns={[
            { key: "name", label: "Member", avatar: "avatar" },
            { key: "what", label: "What", tag: "tone" },
            { key: "at", label: "When", format: "relative" },
            { key: "line", label: "Details" },
          ]}
          empty="Nothing happened in this time. Every press of Verify shows up here." />
      </Tab>

      <Tab title="Settings">
        <Text tone="muted">The same settings as /settings in Discord. Each part saves on its own.</Text>
        <Section title="The check">
          <Form action={bot.method("verification_settings")} args={{ part: "check" }} submit="Save">
            <Field name="challenge" label="Challenge" type="select" default={bot.data("verification_overview").settings.challenge}
              choices={[{ label: "Tap the emoji", value: "emoji" }, { label: "Just press Verify", value: "button" }, { label: "Answer the question", value: "question" }]}
              hint="Tap the emoji stops most scripts and bothers nobody." />
            <Field name="question" label="Question" type="text" max={200} default={bot.data("verification_overview").settings.question}
              hint="Easy for a person, useful for staff to read, hard for a script." />
            <Field name="goodAnswer" label="What counts as a good answer" type="text" max={300} default={bot.data("verification_overview").settings.goodAnswer}
              hint="Empty means any real answer. For example, “It mentions Minecraft.”" />
            <Field name="verification_newAccounts" label="Ask the question to accounts under" type="duration" min={0} max={31536000000} required
              default={bot.data("verification_overview").settings.verification_newAccounts} hint="They answer the question as well as the check. 0 means never." />
            <Field name="checkNames" label="Check names" type="boolean" default={bot.data("verification_overview").settings.checkNames}
              hint="Names that pretend to be staff or advertise go to staff." />
            <Field name="agreeRules" label="Agree to the rules" type="boolean" default={bot.data("verification_overview").settings.agreeRules}
              hint="The check doubles as agreeing to the rules." />
          </Form>
        </Section>

        <Section title="Rules" when={!bot.data("verification_overview").welcome_on}>
          <Form action={bot.method("verification_settings")} args={{ part: "rules" }} submit="Save">
            <Field name="rules" label="Rules" type="text" multiline max={1000} default={bot.data("verification_overview").settings.rules}
              hint="Shown in the check when Agree to the rules is on." />
            <Field name="verification_rulesChannel" label="Full rules channel" type="channel" default={bot.data("verification_overview").settings.verification_rulesChannel}
              hint="Linked under the rules." />
          </Form>
        </Section>

        <Section title="Staff">
          <Form action={bot.method("verification_settings")} args={{ part: "staff" }} submit="Save">
            <Field name="review" label="Staff review" type="select" default={bot.data("verification_overview").settings.review}
              choices={[{ label: "When the checks aren't sure", value: "unsure" }, { label: "Never", value: "never" }, { label: "Everyone", value: "everyone" }]}
              hint="A person looks at the unclear cases only." />
            <Field name="verification_staffYounger" label="Staff let in accounts under" type="duration" min={0} max={31536000000} required
              default={bot.data("verification_overview").settings.verification_staffYounger} hint="They wait until staff let them in, or with Staff review on Never, until they're old enough. 0 means off." />
            <Field name="verification_staffChannel" label="Staff channel" type="channel" channelTypes={["text"]}
              default={bot.data("verification_overview").settings.verification_staffChannel} hint="Reviews and raid alerts." />
            <Field name="verification_staffRoles" label="Staff roles" type="role" multiple max={25}
              default={bot.data("verification_overview").settings.verification_staffRoles} hint="Who may let people in from the cards, besides anyone with a moderator permission. Shared by the whole bot." />
            <Field name="verification_logChannel" label="Log channel" type="channel" channelTypes={["text"]}
              default={bot.data("verification_overview").settings.verification_logChannel} hint="Every pass, miss and decision." />
          </Form>
          <Text size="sm" tone="muted">{bot.data("verification_overview").help_line}</Text>
        </Section>

        <Section title="Roles">
          <Form action={bot.method("verification_settings")} args={{ part: "roles" }} submit="Save">
            <Field name="verification_verifiedRole" label="Verified role" type="role" default={bot.data("verification_overview").settings.verification_verifiedRole}
              hint="Opens the server. Passing gives it. A role the server already uses works too." />
            <Field name="verification_alsoGive" label="Also give" type="role" multiple max={5} default={bot.data("verification_overview").settings.verification_alsoGive}
              hint="More roles for people who pass, like a Member role." />
            <Field name="verification_unverifiedRole" label="Unverified role" type="role" default={bot.data("verification_overview").settings.verification_unverifiedRole}
              hint="For servers that gate with one. Taken when people pass." />
          </Form>
        </Section>

        <Section title="The Verify button">
          <Form action={bot.method("verification_settings")} args={{ part: "panel" }} submit="Save">
            <Field name="panelMessage" label="Panel message" type="text" multiline max={1000} default={bot.data("verification_overview").settings.panelMessage}
              hint="{server} is the server's name. ## makes a big line, -# a small one. The posted panel changes when you save." />
            <Message of={bot.data("verification_overview").panel} live />
          </Form>
          <Form action={bot.method("verification_settings")} args={{ part: "arrival" }} submit="Save">
            <Field name="verification_sendTo" label="Send them to" type="channel" default={bot.data("verification_overview").settings.verification_sendTo}
              hint="Named in the “You're in” message." />
            <Field name="beforeSetup" label="Members from before setup skip it" type="boolean" default={bot.data("verification_overview").settings.beforeSetup}
              hint="One tap for people already here." />
          </Form>
          <Section title="Posted in" fact when={bot.data("verification_overview").set_up}>
            <Text format="channel">{bot.data("verification_overview").panel_channel}</Text>
          </Section>
          <Button action={bot.method("verification_act")} args={{ action: "post_panel" }} label="Post the Verify button again"
            when={bot.data("verification_overview").set_up} confirm="A new panel goes in the same channel. The old one stays until you delete it." submit="Post it">
            <Text title>Post the Verify button again?</Text>
          </Button>
        </Section>

        <Section title="Raid mode">
          <Form action={bot.method("verification_settings")} args={{ part: "raid" }} submit="Save">
            <Field name="raidAt" label="Raid mode at" type="number" min={0} max={100} required default={bot.data("verification_overview").settings.raidAt}
              hint="New accounts (under 30 days) starting to verify within 2 minutes. Three times as many of any age count too. 0 means only by hand." />
            <Field name="raidMode" label="When raid mode is on" type="select" default={bot.data("verification_overview").settings.raidMode}
              choices={[{ label: "Stricter", value: "stricter" }, { label: "Staff check everyone", value: "staff" }, { label: "Pause", value: "pause" }]}
              hint="Stricter means everyone answers the question and accounts under 7 days wait for staff, so real people keep coming in." />
            <Field name="verification_raidLasts" label="Raid mode lasts" type="duration" min={300000} max={86400000} required
              default={bot.data("verification_overview").settings.verification_raidLasts} hint="How long it stays on after the last burst." />
          </Form>
        </Section>

        <Section title="Roblox" when={bot.data("verification_overview").roblox_on}>
          <Form action={bot.method("verification_settings")} args={{ part: "roblox" }} submit="Save">
            <Field name="robloxRequired" label="Linking a Roblox account is required" type="boolean" default={bot.data("verification_overview").settings.robloxRequired}
              hint="The Roblox link replaces the emoji." />
          </Form>
        </Section>

        <Section title="Minecraft" when={bot.data("verification_overview").minecraft_on}>
          <Form action={bot.method("verification_settings")} args={{ part: "minecraft" }} submit="Save">
            <Field name="minecraftRequired" label="Linking is required" type="boolean" default={bot.data("verification_overview").settings.minecraftRequired}
              hint="Members enter their Minecraft name in the check." />
            <Field name="minecraftOnePer" label="One account per member" type="boolean" default={bot.data("verification_overview").settings.minecraftOnePer}
              hint="A name linked to someone else goes to staff." />
            <Field name="minecraftNames" label="Minecraft names" type="select" default={bot.data("verification_overview").settings.minecraftNames}
              choices={[{ label: "Trust them", value: "trust" }, { label: "Staff confirm them", value: "staff" }]} hint="Names can't be proven." />
          </Form>
        </Section>

        <Section title="Removing people" when={bot.data("verification_overview").kicks_on}>
          <Form action={bot.method("verification_settings")} args={{ part: "kicks" }} submit="Save">
            <Field name="verification_removeAfter" label="Remove people who haven't verified after" type="duration" min={0} max={2592000000} required
              default={bot.data("verification_overview").settings.verification_removeAfter} hint="0 means off. Without joins, only people who pressed Verify." />
            <Field name="removeMisses" label="Remove people after 6 misses in a day" type="boolean" default={bot.data("verification_overview").settings.removeMisses} />
          </Form>
        </Section>

        <Section title="Hiding the verify channel" when={bot.data("verification_overview").channels_on}>
          <Form action={bot.method("verification_settings")} args={{ part: "channels" }} submit="Save">
            <Field name="hideVerify" label="Hide the verify channel after" type="boolean" default={bot.data("verification_overview").settings.hideVerify}
              hint="Keeps verified members' channel list clean." />
          </Form>
        </Section>
      </Tab>
    </Tabs>

    <Window id="person" title="Member">
      {(row) => (
        <Section>
          <Person name={row.name} avatar={row.avatar} />
          <Text when={bot.data("verification_person", { member: row.user_id }).status_line}>{bot.data("verification_person", { member: row.user_id }).status_line}</Text>
          <Section title="Account made" fact when={bot.data("verification_person", { member: row.user_id }).account_at}>
            <Text format="date">{bot.data("verification_person", { member: row.user_id }).account_at}</Text>
          </Section>
          <Section title="Joined" fact when={bot.data("verification_person", { member: row.user_id }).joined_at}>
            <Text format="date">{bot.data("verification_person", { member: row.user_id }).joined_at}</Text>
          </Section>
          <Section title="User ID" fact>
            <Text>{row.user_id}</Text>
          </Section>
          <Section title="Agreed to the rules" fact when={bot.data("verification_person", { member: row.user_id }).rules_at}>
            <Text format="date">{bot.data("verification_person", { member: row.user_id }).rules_at}</Text>
          </Section>
          <Section title="Roblox" fact when={bot.data("verification_person", { member: row.user_id }).roblox_line}>
            <Text>{bot.data("verification_person", { member: row.user_id }).roblox_line}</Text>
          </Section>
          <Section title="Minecraft" fact when={bot.data("verification_person", { member: row.user_id }).minecraft_line}>
            <Text>{bot.data("verification_person", { member: row.user_id }).minecraft_line}</Text>
          </Section>
          <Section title="Reason they see" when={bot.data("verification_person", { member: row.user_id }).deny_reason}>
            <Text quote>{bot.data("verification_person", { member: row.user_id }).deny_reason}</Text>
          </Section>
          <Section title="Their answer" when={bot.data("verification_person", { member: row.user_id }).answer}>
            <Text size="sm" tone="muted" when={bot.data("verification_person", { member: row.user_id }).question_line}>{bot.data("verification_person", { member: row.user_id }).question_line}</Text>
            <Text quote>{bot.data("verification_person", { member: row.user_id }).answer}</Text>
          </Section>
          <Text when={bot.data("verification_person", { member: row.user_id }).why_line}>{bot.data("verification_person", { member: row.user_id }).why_line}</Text>
          <Text size="sm" tone="muted" when={bot.data("verification_person", { member: row.user_id }).signals_line}>{bot.data("verification_person", { member: row.user_id }).signals_line}</Text>
          <Text size="sm" tone="muted" when={bot.data("verification_person", { member: row.user_id }).misses_line}>{bot.data("verification_person", { member: row.user_id }).misses_line}</Text>
          <Text size="sm" tone="muted" when={bot.data("verification_person", { member: row.user_id }).break_line}>{bot.data("verification_person", { member: row.user_id }).break_line}</Text>
          <Text tone="muted" when={bot.data("verification_person", { member: row.user_id }).missing_line}>{bot.data("verification_person", { member: row.user_id }).missing_line}</Text>
          <Button action={bot.method("verification_act")} args={{ action: "approve", member: row.user_id }} label="Approve"
            when={bot.data("verification_person", { member: row.user_id }).can_approve} />
          <Button action={bot.method("verification_act")} args={{ action: "deny", member: row.user_id }} label="Deny" tone="danger"
            when={bot.data("verification_person", { member: row.user_id }).can_deny}
            confirm="They see your reason the next time they press Verify.">
            <Text title>Turn {row.name} away?</Text>
            <Field name="reason" label="Reason (they'll see it)" type="text" multiline max={200} hint="Without one, they're told staff couldn't let them in." />
            <Field name="remove" label="Also remove them from the server" type="boolean" when={row.can_kick} hint="Someone removed gets no ping." />
            <Text size="sm" tone="muted" when={bot.data("verification_person", { member: row.user_id }).remove_line}>{bot.data("verification_person", { member: row.user_id }).remove_line}</Text>
          </Button>
          <Button action={bot.method("verification_act")} args={{ action: "verify", member: row.user_id }} label="Verify now"
            when={bot.data("verification_person", { member: row.user_id }).can_verify} />
          <Button action={bot.method("verification_act")} args={{ action: "remove", member: row.user_id }} label="Remove verification" tone="danger"
            when={bot.data("verification_person", { member: row.user_id }).can_remove} confirm="They verify again from the start.">
            <Text title>Remove {row.name}'s verification?</Text>
            <Text>The bot takes the Verified role and the roles that come with it. The next time they press Verify, they get the full check.</Text>
          </Button>
          <Button action={bot.method("verification_act")} args={{ action: "reset", member: row.user_id }} label="Reset"
            when={bot.data("verification_person", { member: row.user_id }).can_reset}
            confirm="Their misses, breaks and any denial are cleared, so they can press Verify and try again.">
            <Text title>Reset {row.name}?</Text>
          </Button>
          <Button action={bot.method("verification_act")} args={{ action: "unlink", member: row.user_id }} label="Unlink Minecraft"
            when={bot.data("verification_person", { member: row.user_id }).can_unlink} confirm="They can link a name again the next time they press Verify.">
            <Text title>Unlink {row.name}'s Minecraft name?</Text>
          </Button>
          <Section title="The last 30 days">
            <List of={bot.data("verification_people", { view: "member", member: row.user_id }).rows} paged limit={10} empty="Nothing in the last 30 days.">
              {(row) => (
                <Section>
                  <Tag text={row.what} tone={row.tone} />
                  <Text size="sm" tone="muted" format="relative">{row.at}</Text>
                  <Text size="sm" tone="muted" when={row.line}>{row.line}</Text>
                </Section>
              )}
            </List>
          </Section>
        </Section>
      )}
    </Window>
  </Page>
);
