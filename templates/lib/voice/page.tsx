import { Page, Section, Text, Stat, Tabs, Tab, Table, List, Form, Field, Switch, Button, Tag, Window, bot } from "@camel/ui";

export default (
  <Page title="Voice" access="guildAdmin" refresh="live" order={50}>
    <Section columns={4}>
      <Stat label="Right now" value={bot.data("voice_overview").now} icon="mic" hint={bot.data("voice_overview").now_hint} />
      <Stat label="Talked to it today" value={bot.data("voice_overview").speakers} format="number" icon="users" />
      <Stat label="People it remembers" value={bot.data("voice_overview").remembered} format="number" icon="book-open"
        when={bot.data("voice_overview").memory_here} />
      <Stat label="Not listened to" value={bot.data("voice_overview").tuned_out} format="number" icon="shield" />
    </Section>

    <Text tone="muted" when={bot.data("voice_overview").problem_line}>{bot.data("voice_overview").problem_line}</Text>
    <Text format="channel" when={bot.data("voice_overview").problem_channel}>{bot.data("voice_overview").problem_channel}</Text>

    <Tabs>
      <Tab title="Voice">
        <Text tone="muted" unless={bot.data("voice_overview").in_call}>{bot.data("voice_overview").join_line}</Text>
        <Section title="In a call" icon="mic" when={bot.data("voice_overview").in_call}>
          <Text>{bot.data("voice_overview").call_line}</Text>
          <Text format="channel" when={bot.data("voice_overview").call_channel}>{bot.data("voice_overview").call_channel}</Text>
          <Button action={bot.method("voice_leave")} label="Send it away" confirm="It leaves the call now. Someone can ask it to join again.">
            <Text title>Send it out of the call?</Text>
          </Button>
        </Section>
        <Section title={bot.data("voice_overview").name_title} icon="bot">
          <Text>{bot.data("voice_overview").who_line}</Text>
          <Text size="sm" tone="muted">{bot.data("voice_overview").wake_line}</Text>
          <Text size="sm" tone="muted" when={bot.data("voice_overview").games_line}>{bot.data("voice_overview").games_line}</Text>
          <Text size="sm" tone="muted">Its name, character and voice are the bot owner's. Change them by chatting with camel-builder.</Text>
        </Section>
        <Section title="How it behaves here">
          <Switch label="Answers when typed to" hint="When someone mentions it or replies to it in a channel, it answers in writing, as the same character."
            value={bot.data("voice_overview").text_replies} action={bot.method("voice_settings")} args={{ key: "textReplies" }}
            when={bot.data("voice_overview").shows_text_replies} />
          <Switch label="Remembers when asked" hint="People can ask it to remember something about themselves. Anyone can clear theirs with their own forget‑me command."
            value={bot.data("voice_overview").memory} action={bot.method("voice_settings")} args={{ key: "memory" }}
            when={bot.data("voice_overview").shows_memory} />
          <Switch label="How-to line in calls" hint="When it hears the first words in a call, one small line in the call's chat says how to talk to it. At most every 6 hours."
            value={bot.data("voice_overview").hint} action={bot.method("voice_settings")} args={{ key: "hint" }} />
        </Section>
        <Section when={bot.data("voice_overview").shows_form}>
        <Form action={bot.method("voice_settings")} args={{ key: "form" }} submit="Save">
          <Field name="voice_idle_leave" label="Leaves a quiet call after" type="duration" min={0} max={14400000}
            default={bot.data("voice_overview").idle_leave} hint="It leaves when nobody has talked to it for this long. 0 keeps it until camel's own limits: a silent or empty call, 4 hours, or the bot running out of AI." />
          <Field name="server_notes" label="What it should know" type="text" multiline max={1000}
            default={bot.data("voice_overview").server_notes} hint="Facts about this server, like rules, events and who's who. Anyone in a call may hear them." />
        </Form>
        </Section>
        <Section when={bot.data("voice_overview").shows_idle_form}>
        <Form action={bot.method("voice_settings")} args={{ key: "idle" }} submit="Save">
          <Field name="voice_idle_leave" label="Leaves a quiet call after" type="duration" min={0} max={14400000}
            default={bot.data("voice_overview").idle_leave} hint="It leaves when nobody has talked to it for this long. 0 keeps it until camel's own limits: a silent or empty call, 4 hours, or the bot running out of AI." />
        </Form>
        </Section>
      </Tab>

      <Tab title="Call notes">
        <Section title="Call notes are off" when={bot.data("voice_overview").notes_off}>
          <Text>Get a short summary after each call. It says who talked and what was decided. It keeps what's said in calls as text for 7 days. It announces notes when it first hears someone in a call.</Text>
          <Button action={bot.method("voice_settings")} args={{ key: "notes", enable: true }} label="Take notes of calls"
            confirm="It announces notes when it first hears someone in a call. What's said is kept for 7 days." submit="Turn on">
            <Text title>Take notes of calls?</Text>
            <Field name="voice_notes_channel" label="Post summaries in (optional)" type="channel" channelTypes={["text", "announcement"]}
              hint="Leave it empty and people ask the bot for them." />
          </Button>
        </Section>
        <Section when={bot.data("voice_overview").notes_on}>
          <Text>{bot.data("voice_overview").notes_line}</Text>
          <List of={bot.data("voice_calls").rows} paged limit={10} opens="call"
            empty="No summaries to show here yet. Summaries posted to the notes channel show here.">
            {(row) => (
              <Section>
                <Text>{row.title}</Text>
                <Text size="sm" tone="muted">{row.when_line}</Text>
                <Text size="sm" tone="muted">{row.people_line}</Text>
              </Section>
            )}
          </List>
          <Text size="sm" tone="muted" when={bot.data("voice_calls").hidden_line}>{bot.data("voice_calls").hidden_line}</Text>
          <Button action={bot.method("voice_settings")} args={{ key: "notes", enable: false }} label="Stop taking notes" tone="danger"
            confirm="What it kept for call notes and every summary are deleted now. Its conversation memory and saved notes about people stay.">
            <Text title>Stop taking notes?</Text>
          </Button>
        </Section>
      </Tab>

      <Tab title="Memory">
        <Text when={bot.data("voice_overview").character_line}>{bot.data("voice_overview").character_line}</Text>
        <Section when={bot.data("voice_overview").memory_here}>
          <Text tone="muted">It never shows what people asked it to remember. When memory is on, each person can hear theirs by asking it. They can clear theirs with their own forget‑me command.</Text>
          <Section when={bot.data("voice_overview").has_notes}>
            <Table of={bot.data("voice_people", { view: "memory" }).rows} paged limit={25} search="Search by name"
              columns={[
                { key: "name", label: "Member", avatar: "avatar" },
                { key: "notes", label: "Notes", format: "number" },
                { key: "saved_at", label: "Last saved", format: "relative" },
              ]}
              empty="It doesn't remember anything about anyone yet.">
              {(row) => (
                <Button action={bot.method("voice_forget")} args={{ member: row.user_id }} label="Forget" tone="danger"
                  confirm="It forgets what they asked it to remember and the call notes of their words. Summaries already posted stay.">
                  <Text title>Forget {row.name}?</Text>
                </Button>
              )}
            </Table>
          </Section>
          <Section unless={bot.data("voice_overview").has_notes}>
            <Table of={bot.data("voice_people", { view: "memory" }).rows} paged limit={25}
              columns={[
                { key: "name", label: "Member", avatar: "avatar" },
                { key: "notes", label: "Notes", format: "number" },
                { key: "saved_at", label: "Last saved", format: "relative" },
              ]}
              empty="It doesn't remember anything about anyone yet.">
              {(row) => (
                <Button action={bot.method("voice_forget")} args={{ member: row.user_id }} label="Forget" tone="danger"
                  confirm="It forgets what they asked it to remember and the call notes of their words. Summaries already posted stay.">
                  <Text title>Forget {row.name}?</Text>
                </Button>
              )}
            </Table>
          </Section>
        </Section>
        <Section title="Forget more" fold when={bot.data("voice_overview").forget_more}>
          <Button action={bot.method("voice_forget")} args={{ what: "calls" }} label="Forget recent calls"
            confirm="It forgets recent calls and text chats, and leaves a call it's in now. Call notes and summaries stay.">
            <Text title>Forget recent calls?</Text>
          </Button>
          <Button action={bot.method("voice_forget")} args={{ what: "notes" }} label="Forget what people asked it to remember" tone="danger"
            confirm="Every person's saved notes are deleted. Calls, chats and summaries stay." when={bot.data("voice_overview").has_notes}>
            <Text title>Forget everyone's notes?</Text>
          </Button>
          <Button action={bot.method("voice_forget")} args={{ what: "all" }} label="Forget everything" tone="danger"
            confirm="Calls, text chats, call notes, summaries, the current game and voice's saved notes are cleared. Notes kept by the character stay.">
            <Text title>Forget everything?</Text>
          </Button>
        </Section>
      </Tab>

      <Tab title="Not listened to">
        <Text tone="muted">{bot.data("voice_overview").tuned_line}</Text>
        <Table of={bot.data("voice_people", { view: "tuned" }).rows} paged limit={25}
          columns={[
            { key: "name", label: "Member", avatar: "avatar" },
            { key: "at", label: "Since", format: "relative" },
          ]}
          empty="Staff haven't told it to stop listening to anyone.">
          {(row) => (
            <Button action={bot.method("voice_listen")} args={{ member: row.user_id, on: true }} label="Listen again"
              confirm="It hears them again from the next call.">
              <Text title>Listen to {row.name} again?</Text>
            </Button>
          )}
        </Table>
        <Button action={bot.method("voice_listen")} args={{ on: false }} label="Stop listening to someone" submit="Stop listening"
          confirm="The bot stops hearing them in calls. A call can leave out only a few people, so it may wait for room.">
          <Text title>Stop listening to someone</Text>
          <Field name="voice_member" label="Member" type="member" required />
        </Button>
      </Tab>
    </Tabs>

    <Window id="call" title="Call notes">
      {(row) => (
        <>
          <Text title>{row.title}</Text>
          <Text size="sm" tone="muted">{row.when_line}</Text>
          <Text size="sm" tone="muted">{row.people_line}</Text>
          <Text format="markdown">{row.summary}</Text>
        </>
      )}
    </Window>
  </Page>
);
