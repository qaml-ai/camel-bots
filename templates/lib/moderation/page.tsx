import { Page, Section, Text, Stat, Tabs, Tab, Table, List, Field, Button, Person, Tag, DiscordLink, Window, bot } from "@camel/ui";

export default (
  <Page title="Moderation" access="guildAdmin" refresh="live" order={10}>
    <Section>
      <Stat label="Needs a look" value={bot.data("moderation_overview").open} format="number" />
      <Stat label="Bot removals today" value={bot.data("moderation_overview").removed} format="number" />
      <Stat label="Undone of those" value={bot.data("moderation_overview").undone} format="number" />
      <Stat label="People with strikes" value={bot.data("moderation_overview").people} format="number" />
    </Section>

    <Tabs>
      <Tab title="Needs a look">
        <Section title="Possible raid" tone="danger" when={bot.data("moderation_overview").raid}>
          <Text>{bot.data("moderation_overview").raid.started_line}</Text>
          <Text>{bot.data("moderation_overview").raid.done_line}</Text>
          <Button action={bot.method("moderation_raid")} label="End raid mode"
            args={{ raid: bot.data("moderation_overview").raid.raid_id, what: "end" }} />
          <Button action={bot.method("moderation_raid")} label="It's not a raid"
            args={{ raid: bot.data("moderation_overview").raid.raid_id, what: "not" }} when={bot.data("moderation_overview").raid.can_not} />
          <Button action={bot.method("moderation_raid")} label="Ban the spam accounts" tone="danger"
            args={{ raid: bot.data("moderation_overview").raid.raid_id, what: "ban", accounts: bot.data("moderation_overview").raid.accounts }}
            when={bot.data("moderation_overview").raid.can_ban} confirm="Their messages from the last day are deleted too.">
            <Text title>{bot.data("moderation_overview").raid.ban_title}</Text>
            <Text>{bot.data("moderation_overview").raid.ban_line}</Text>
          </Button>
        </Section>
        <Text tone="muted">What the bot removed or wasn't sure about in the last 30 days. Say if it got each one right.</Text>
        <List of={bot.data("moderation_cases", { view: "open" }).rows} paged limit={10} opens="member"
          empty="Nothing needs a look. New flags show up here and in your alerts channel.">
          {(row) => (
            <Section>
              <Person name={row.name} avatar={row.avatar} time={row.at} />
              <Tag text={row.tag} tone={row.tone} />
              <Text quote when={row.text}>{row.text}</Text>
              <Text quote spoiler when={row.spoiler_text}>{row.spoiler_text}</Text>
              <Text tone="muted" when={row.gone_line}>{row.gone_line}</Text>
              <Text size="sm" tone="muted">{row.rule}</Text>
              <DiscordLink channel={row.channel_id} message={row.message_id} name={row.channel_name} />
              <Text size="sm" tone="muted" when={row.ai_line}>{row.ai_line}</Text>
              <Text size="sm" tone="muted" when={row.times_line}>{row.times_line}</Text>
              <Text size="sm" tone="muted" when={row.note_line}>{row.note_line}</Text>
              <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "right" }}
                label="Right call" when={row.can_right} />
              <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "delete" }}
                label="Delete it" tone="danger" when={row.can_delete} confirm="The message is deleted.">
                <Text title>Delete this message?</Text>
                <Text>{row.delete_line}</Text>
              </Button>
              <Button action={bot.method("moderation_undo")} args={{ case: row.case_id, cases: row.undo_cases }} label="Undo" when={row.can_undo}
                confirm="This takes back what was done.">
                <Text title>Undo this?</Text>
                <Text>{row.undo_line}</Text>
              </Button>
              <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "remove" }}
                label="Remove it" tone="danger" when={row.can_remove} confirm="The message is deleted.">
                <Text title>Remove this message?</Text>
                <Text>{row.remove_line}</Text>
                <Field name="strike" label="Give a strike" type="boolean" default={true} when={row.gives_strike} />
              </Button>
              <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "fine" }}
                label="It's fine" when={row.can_fine} />
              <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "onit" }}
                label="I'm on it" when={row.can_onit} />
              <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "joke" }}
                label="It was a joke" when={row.can_joke} />
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="People">
        <Table of={bot.data("moderation_people").rows} paged limit={10} opens="member" search="Search by name or ID"
          filters={[{ name: "who", label: "Show", choices: [
            { label: "With strikes now", value: "strikes" }, { label: "Anyone with a record", value: "all" }] }]}
          columns={[
            { key: "name", label: "Member", avatar: "avatar" },
            { key: "strikes", label: "Strikes", format: "number" },
            { key: "next", label: "Next strike" },
            { key: "last_at", label: "Last case", format: "relative" },
            { key: "cases", label: "Times on record", format: "number" },
          ]}
          empty="No one has strikes right now." />
      </Tab>

      <Tab title="Appeals">
        <List of={bot.data("moderation_cases", { view: "appeals" }).rows} paged limit={10} opens="case"
          empty="No appeals waiting.">
          {(row) => (
            <Section>
              <Person name={row.name} avatar={row.avatar} time={row.at} />
              <Text quote>{row.appeal}</Text>
              <Text size="sm" tone="muted">{row.what}</Text>
              <Text size="sm" tone="muted">{row.case_line}</Text>
              <Text size="sm" tone="muted" when={row.rule}>{row.rule}</Text>
              <Text size="sm" tone="muted" when={row.ticket_id}>Answer it in the ticket</Text>
              <DiscordLink channel={row.ticket_id} name={row.ticket_name} when={row.ticket_id} />
              <Button action={bot.method("moderation_appeal")} args={{ case: row.case_id, answer: "accept" }}
                label="Accept" when={row.can_accept} confirm="Their appeal is marked accepted.">
                <Text title>Accept this appeal?</Text>
                <Text>{row.accept_line}</Text>
                <Field name="note" label="A note for them" type="text" multiline max={500} />
              </Button>
              <Button action={bot.method("moderation_appeal")} args={{ case: row.case_id, answer: "keep" }}
                label="Keep it" when={row.can_answer} confirm="What was done stays.">
                <Text title>Keep the decision?</Text>
                <Text>{row.keep_line}</Text>
                <Field name="note" label="A note for them" type="text" multiline max={500} />
              </Button>
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="History">
        <List of={bot.data("moderation_cases", { view: "all" }).rows} paged limit={10} opens="case"
          search="Search by name, ID or case number"
          filters={[
            { name: "what", label: "What happened", choices: [
              { label: "Everything", value: "all" }, { label: "Warned", value: "warn" },
              { label: "Timed out", value: "timeout" }, { label: "Kicked", value: "kick" },
              { label: "Banned", value: "ban" }, { label: "Message removed", value: "remove" },
              { label: "Notes", value: "note" }] },
            { name: "by", label: "By", choices: [
              { label: "Anyone", value: "all" }, { label: "The bot", value: "bot" }, { label: "Staff", value: "staff" }] },
            { name: "when", label: "When", choices: [
              { label: "Any time", value: "all" }, { label: "Today", value: "today" },
              { label: "The last 7 days", value: "7d" }, { label: "The last 30 days", value: "30d" }] },
          ]}
          empty="No cases yet. When the bot or a moderator acts, it is listed here.">
          {(row) => (
            <Section>
              <Person name={row.name} avatar={row.avatar} time={row.at} />
              <Tag text={row.tag} tone={row.tone} when={row.tag} />
              <Text size="sm" tone="muted">{row.what}</Text>
              <Text size="sm" tone="muted">{row.by}</Text>
              <Text size="sm" tone="muted">{row.case_line}</Text>
            </Section>
          )}
        </List>
      </Tab>
    </Tabs>

    <Text tone="muted" when={bot.data("moderation_overview").help_line}>{bot.data("moderation_overview").help_line}</Text>

    <Window id="member" title="Member">
      {(row) => (
        <Section>
          <Person name={row.name} avatar={row.avatar} />
          <Text when={bot.data("moderation_person", { member: row.user_id }).now_line}>{bot.data("moderation_person", { member: row.user_id }).now_line}</Text>
          <Section title="Account made" fact>
            <Text format="date">{bot.data("moderation_person", { member: row.user_id }).account_at}</Text>
          </Section>
          <Section title="Joined" fact>
            <Text format="date">{bot.data("moderation_person", { member: row.user_id }).joined_at}</Text>
          </Section>
          <Section title="User ID" fact>
            <Text>{row.user_id}</Text>
          </Section>
          <Section>
            <Stat label="Strikes now" value={bot.data("moderation_person", { member: row.user_id }).strikes} format="number" />
            <Stat label="Next strike" value={bot.data("moderation_person", { member: row.user_id }).next} />
          </Section>
          <Section title="Record">
            <Button action={bot.method("moderation_act")} args={{ member: row.user_id, what: "note" }} label="Add a note"
              confirm="They aren't told about notes.">
              <Field name="note" label="Note" type="text" multiline max={500} required />
            </Button>
            <List of={bot.data("moderation_cases", { view: "member", member: row.user_id }).rows} paged limit={10}
              empty="Nothing on their record.">
              {(row) => (
                <Section>
                  <Text>{row.what}</Text>
                  <Tag text={row.tag} tone={row.tone} when={row.tag} />
                  <Text size="sm" tone="muted" when={row.rule}>{row.rule}</Text>
                  <Text when={row.reason}>{row.reason}</Text>
                  <Text size="sm" tone="muted">{row.by}</Text>
                  <Text size="sm" tone="muted">{row.case_line}</Text>
                  <Text size="sm" tone="muted" format="relative">{row.at}</Text>
                  <Button action={bot.method("moderation_unstrike")} args={{ case: row.case_id }} label="Remove strike"
                    when={row.counts} confirm="This strike stops counting.">
                    <Text title>Remove this strike?</Text>
                    <Text>{row.unstrike_line}</Text>
                  </Button>
                </Section>
              )}
            </List>
          </Section>
          <Text tone="muted" when={bot.data("moderation_person", { member: row.user_id }).missing_line}>{bot.data("moderation_person", { member: row.user_id }).missing_line}</Text>
          <Button action={bot.method("moderation_allow_appeals")} args={{ member: row.user_id }} label="Allow appeals"
            when={bot.data("moderation_person", { member: row.user_id }).can_allow} confirm="They can appeal again.">
            <Text title>Allow appeals from {row.name}?</Text>
          </Button>
          <Button action={bot.method("moderation_act")} args={{ member: row.user_id, what: "warn" }} label="Warn"
            when={bot.data("moderation_person", { member: row.user_id }).can_warn} confirm="They get a strike.">
            <Text title>Warn {row.name}?</Text>
            <Text>{bot.data("moderation_person", { member: row.user_id }).warn_line}</Text>
            <Text>{bot.data("moderation_person", { member: row.user_id }).told_line}</Text>
            <Field name="reason" label="Reason" type="text" multiline max={300} required />
          </Button>
          <Button action={bot.method("moderation_act")} args={{ member: row.user_id, what: "timeout" }} label="Time out"
            when={bot.data("moderation_person", { member: row.user_id }).can_timeout} confirm="They can't send messages or join voice until it ends. No strike is added.">
            <Text title>Time out {row.name}?</Text>
            <Text>{bot.data("moderation_person", { member: row.user_id }).told_line}</Text>
            <Field name="length" label="How long" type="select" default="1h"
              choices={[{ label: "10 mins", value: "10m" }, { label: "1 hour", value: "1h" }, { label: "1 day", value: "1d" },
                { label: "1 week", value: "1w" }, { label: "28 days", value: "28d" }]} />
            <Field name="reason" label="Reason" type="text" multiline max={300} />
          </Button>
          <Button action={bot.method("moderation_act")} args={{ member: row.user_id, what: "kick" }} label="Kick" tone="danger"
            when={bot.data("moderation_person", { member: row.user_id }).can_kick} confirm="They are removed from the server. They can join again with an invite.">
            <Text title>Kick {row.name}?</Text>
            <Text>{bot.data("moderation_person", { member: row.user_id }).told_line}</Text>
            <Field name="reason" label="Reason" type="text" multiline max={300} />
          </Button>
          <Button action={bot.method("moderation_act")} args={{ member: row.user_id, what: "ban" }} label="Ban" tone="danger"
            when={bot.data("moderation_person", { member: row.user_id }).can_ban} confirm="They can't join again until the ban ends or you undo it.">
            <Text title>Ban {row.name}?</Text>
            <Text>{bot.data("moderation_person", { member: row.user_id }).told_line}</Text>
            <Field name="reason" label="Reason" type="text" multiline max={300} />
            <Field name="delete" label="Delete their messages" type="select" default="day"
              choices={[{ label: "Don't delete", value: "none" }, { label: "The last hour", value: "hour" },
                { label: "The last day", value: "day" }, { label: "The last 7 days", value: "week" }]} />
            <Field name="length" label="How long" type="select" default="forever"
              choices={[{ label: "Forever", value: "forever" }, { label: "1 day", value: "1d" },
                { label: "7 days", value: "7d" }, { label: "30 days", value: "30d" }]} />
          </Button>
        </Section>
      )}
    </Window>

    <Window id="case" title="Case">
      {(row) => (
        <Section>
          <Text title>{row.headline}</Text>
          <Text size="sm">{row.case_line}</Text>
          <Text size="sm" format="relative">{row.at}</Text>
          <Section>
            <Person name={row.name} avatar={row.avatar} time={row.at} />
            <Text quote when={bot.data("moderation_case", { case: row.case_id }).text}>{bot.data("moderation_case", { case: row.case_id }).text}</Text>
            <Text quote spoiler when={bot.data("moderation_case", { case: row.case_id }).spoiler_text}>{bot.data("moderation_case", { case: row.case_id }).spoiler_text}</Text>
            <Text tone="muted" when={bot.data("moderation_case", { case: row.case_id }).gone_line}>{bot.data("moderation_case", { case: row.case_id }).gone_line}</Text>
            <Text size="sm" tone="muted" when={bot.data("moderation_case", { case: row.case_id }).files_line}>{bot.data("moderation_case", { case: row.case_id }).files_line}</Text>
          </Section>
          <Section title="Rule" fact when={bot.data("moderation_case", { case: row.case_id }).rule}>
            <Text>{bot.data("moderation_case", { case: row.case_id }).rule}</Text>
          </Section>
          <Section title="Where" fact when={bot.data("moderation_case", { case: row.case_id }).channel_id}>
            <DiscordLink channel={bot.data("moderation_case", { case: row.case_id }).channel_id} message={bot.data("moderation_case", { case: row.case_id }).message_id} name={bot.data("moderation_case", { case: row.case_id }).channel_name} />
          </Section>
          <Section title="Where it stands" fact>
            <Text>{bot.data("moderation_case", { case: row.case_id }).stands_line}</Text>
          </Section>
          <Section columns={1}>
            <Section title="Why the bot acted" fact when={bot.data("moderation_case", { case: row.case_id }).why_line}>
              <Text>{bot.data("moderation_case", { case: row.case_id }).why_line}</Text>
            </Section>
            <Section title="Reason" fact when={bot.data("moderation_case", { case: row.case_id }).reason}>
              <Text>{bot.data("moderation_case", { case: row.case_id }).reason}</Text>
            </Section>
          </Section>
          <Text tone="muted" when={bot.data("moderation_case", { case: row.case_id }).report_line}>{bot.data("moderation_case", { case: row.case_id }).report_line}</Text>
          <Section title="Appeal" when={bot.data("moderation_case", { case: row.case_id }).appeal_what}>
            <Section title="What happened?">
              <Text quote>{bot.data("moderation_case", { case: row.case_id }).appeal_what}</Text>
            </Section>
            <Section title="Why should staff change it?">
              <Text quote>{bot.data("moderation_case", { case: row.case_id }).appeal_why}</Text>
            </Section>
            <Text size="sm" tone="muted" when={bot.data("moderation_case", { case: row.case_id }).ticket_id}>Answer it in the ticket</Text>
            <DiscordLink channel={bot.data("moderation_case", { case: row.case_id }).ticket_id} name={bot.data("moderation_case", { case: row.case_id }).ticket_name}
              when={bot.data("moderation_case", { case: row.case_id }).ticket_id} />
            <Text size="sm" tone="muted" when={bot.data("moderation_case", { case: row.case_id }).answer_line}>{bot.data("moderation_case", { case: row.case_id }).answer_line}</Text>
          </Section>
          <Text tone="muted" when={bot.data("moderation_case", { case: row.case_id }).missing_line}>{bot.data("moderation_case", { case: row.case_id }).missing_line}</Text>
          <Button action={bot.method("moderation_appeal")} args={{ case: row.case_id, answer: "stop" }} label="Stop appeals"
            when={bot.data("moderation_case", { case: row.case_id }).can_stop} confirm="Appeals from them are refused from now on. They are not told until they try.">
            <Text title>Stop appeals from {row.name}?</Text>
          </Button>
          <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "right" }} label="Right call"
            when={bot.data("moderation_case", { case: row.case_id }).can_right} />
          <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "remove" }} label="Remove it" tone="danger"
            when={bot.data("moderation_case", { case: row.case_id }).can_remove} confirm="The message is deleted.">
            <Text title>Remove this message?</Text>
            <Text>{bot.data("moderation_case", { case: row.case_id }).remove_line}</Text>
            <Field name="strike" label="Give a strike" type="boolean" default={true} when={row.gives_strike} />
          </Button>
          <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "delete" }} label="Delete it" tone="danger"
            when={bot.data("moderation_case", { case: row.case_id }).can_delete} confirm="The message is deleted.">
            <Text title>Delete this message?</Text>
            <Text>{bot.data("moderation_case", { case: row.case_id }).delete_line}</Text>
          </Button>
          <Button action={bot.method("moderation_undo")} args={{ case: row.case_id, cases: bot.data("moderation_case", { case: row.case_id }).undo_cases }} label="Undo" when={bot.data("moderation_case", { case: row.case_id }).can_undo}
            confirm="This takes back what was done.">
            <Text title>Undo this?</Text>
            <Text>{bot.data("moderation_case", { case: row.case_id }).undo_line}</Text>
          </Button>
          <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "fine" }} label="It's fine"
            when={bot.data("moderation_case", { case: row.case_id }).can_fine} />
          <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "onit" }} label="I'm on it"
            when={bot.data("moderation_case", { case: row.case_id }).can_onit} />
          <Button action={bot.method("moderation_answer")} args={{ case: row.case_id, answer: "joke" }} label="It was a joke"
            when={bot.data("moderation_case", { case: row.case_id }).can_joke} />
          <Button action={bot.method("moderation_appeal")} args={{ case: row.case_id, answer: "accept" }} label="Accept"
            when={bot.data("moderation_case", { case: row.case_id }).can_accept} confirm="Their appeal is marked accepted.">
            <Text title>Accept this appeal?</Text>
            <Text>{bot.data("moderation_case", { case: row.case_id }).accept_line}</Text>
            <Field name="note" label="A note for them" type="text" multiline max={500} />
          </Button>
          <Button action={bot.method("moderation_appeal")} args={{ case: row.case_id, answer: "keep" }} label="Keep it"
            when={bot.data("moderation_case", { case: row.case_id }).can_answer} confirm="What was done stays.">
            <Text title>Keep the decision?</Text>
            <Text>{bot.data("moderation_case", { case: row.case_id }).keep_line}</Text>
            <Field name="note" label="A note for them" type="text" multiline max={500} />
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
