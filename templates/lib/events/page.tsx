import { Page, Section, Text, Stat, Tabs, Tab, Table, List, Form, Field, Button, Tag, DiscordLink, Window, Message, bot } from "@camel/ui";

export default (
  <Page title="Events" access="member" refresh="live" order={42}>
    <Section columns={4}>
      <Stat label="Coming up" value={bot.data("events_overview").coming} format="number" icon="calendar" />
      <Stat label="Going" value={bot.data("events_overview").going} format="number" icon="users" hint="Across all of them." />
      <Stat label="Waiting for a spot" value={bot.data("events_overview").waiting} format="number" icon="hourglass" />
      <Stat label="Need a look" value={bot.data("events_overview").attention} format="number" icon="triangle-alert" />
    </Section>

    <Section tone="warning" when={bot.data("events_overview").problem_line}>
      <Text>{bot.data("events_overview").problem_line}</Text>
      <Text format="channel" when={bot.data("events_overview").problem_channel}>{bot.data("events_overview").problem_channel}</Text>
    </Section>

    <Tabs>
      <Tab title="Coming up">
      <Section title="These need a look" icon="triangle-alert" when={bot.data("events_overview").attention}>
        <List of={bot.data("events_overview").attention_rows}>
          {(row) => (
            <Section>
              <Text>{row.line}</Text>
              <Button action={bot.method("events_host")} args={{ event: row.id, action: "resume" }} label="Start it again" when={row.can_resume} />
              <Button action={bot.method("events_host")} args={{ event: row.id, action: "repost" }} label="Post the card again" when={row.can_repost} />
            </Section>
          )}
        </List>
      </Section>
        <List of={bot.data("events_list", { view: "upcoming" }).rows} paged limit={12} columns={2} opens="event"
          empty="Nothing planned yet.">
          {(row) => (
            <Section>
              <Text size="lg">{row.title}</Text>
              <Text format="datetime" size="sm" tone="muted">{row.starts_at}</Text>
              <Text size="sm" tone="muted" when={row.place}>{row.place}</Text>
              <Text size="sm" tone="muted" when={row.repeat_line}>{row.repeat_line}</Text>
              <Text size="sm">{row.spots_line}</Text>
              <Tag text={row.mine_tag} tone={row.mine_tone} when={row.mine_tag} />
              <Tag text={row.state_tag} tone={row.state_tone} when={row.state_tag} />
              <Text size="sm" tone="muted" when={row.can_edit}>Open it to see who's going and change it.</Text>
              <Button action={bot.method("events_signup")} args={{ event: row.id, status: "going" }} label="Going" when={row.can_going} />
              <Button action={bot.method("events_signup")} args={{ event: row.id, status: "maybe" }} label="Maybe" when={row.can_maybe} />
              <Button action={bot.method("events_signup")} args={{ event: row.id, status: "no" }} label="Can't go" when={row.can_no} />
              <DiscordLink channel={row.channel_id} message={row.message_id} label="Open the card" when={row.message_id} />
            </Section>
          )}
        </List>
        {/* Reads manager-only data, so members never see a tab they don't have. */}
        <Text size="sm" tone="muted" when={bot.data("events_overview").plan_hint}>{bot.data("events_overview").plan_hint}</Text>
      </Tab>

      <Tab title="Plan an event">
        <Section tone="warning" when={bot.data("events_overview").plan_unset}>
          <Text>{bot.data("events_overview").plan_line}</Text>
        </Section>
        <Text tone="muted" unless={bot.data("events_overview").plan_unset}>{bot.data("events_overview").plan_line}</Text>
        <Form action={bot.method("events_save")} submit="Post it">
          <Field name="title" label="Name" type="text" max={100} required />
          <Field name="events_start" label="Starts" type="datetime" required zone={bot.data("events_overview").plan_zone}
            hint="Everyone sees it in their own time in Discord." />
          <Field name="events_length" label="How long" type="duration" min={900000} max={86400000} default={7200000} />
          <Field name="place" label="Where" type="text" max={100} hint="A voice channel's name, a game server, or a place." />
          <Field name="details" label="Details" type="text" multiline max={1000} />
          <Field name="spots" label="Spots" type="number" min={1} max={1000} hint="Leave it empty for no limit. When it's full, people join a waiting list." />
          <Field name="repeat" label="Repeats" type="select" default="once" choices={[
            { label: "Just once", value: "once" }, { label: "Every week", value: "weekly" }, { label: "Every other week", value: "fortnightly" }]} />
          <Field name="events_days" label="On" type="select" multiple max={7} showIf={{ key: "repeat", equals: ["weekly", "fortnightly"] }}
            hint="Leave it empty for the day it starts." choices={[
            { label: "Monday", value: "1" }, { label: "Tuesday", value: "2" }, { label: "Wednesday", value: "3" }, { label: "Thursday", value: "4" },
            { label: "Friday", value: "5" }, { label: "Saturday", value: "6" }, { label: "Sunday", value: "0" }]} />
          <Field name="events_channel" label="Post it in" type="channel" channelTypes={["text", "announcement"]} required
            default={bot.data("events_overview").event_channel} />
          <Field name="reminder" label="Remind the people going" type="select" default={bot.data("events_overview").reminder}
            choices={bot.data("events_overview").reminder_choices} />
          <Message live of={bot.data("events_preview")} />
        </Form>
      </Tab>

      <Tab title="Past">
        <Section when={bot.data("events_overview").plan_line}>
          <Table of={bot.data("events_list", { view: "past" }).rows} paged limit={25} opens="event" search="Search by name"
            filters={[{ name: "show", label: "Show", choices: [
              { label: "Everything", value: "" }, { label: "Ended", value: "ended" }, { label: "Cancelled", value: "cancelled" }] }]}
            columns={[
              { key: "title", label: "Event" },
              { key: "starts_at", label: "When", format: "datetime", zone: bot.data("events_list", { view: "past" }).zone },
              { key: "going", label: "Said going", format: "number" },
              { key: "host_name", label: "Host" },
            ]}
            empty="Nothing in the last 30 days. Events are kept for 30 days after they end." />
        </Section>
      </Tab>

      <Tab title="Settings">
        <Form action={bot.method("events_settings")} submit="Save">
          <Field name="events_event_channel" label="Events channel" type="channel" channelTypes={["text", "announcement"]}
            default={bot.data("events_overview").event_channel} hint="Where new event cards go." />
          <Field name="events_alert_channel" label="Staff alerts" type="channel" channelTypes={["text"]}
            default={bot.data("events_overview").alert_channel} hint="Where the bot says a card was deleted or a ping didn't go out. Leave it empty to use the event's channel." />
          <Field name="reminder" label="Reminder for new events" type="select" default={bot.data("events_overview").reminder}
            choices={bot.data("events_overview").reminder_choices} hint="Events already planned keep their own." />
          <Field name="zone" label="Server time zone" type="select" default={bot.data("events_overview").zone}
            choices={bot.data("events_overview").zone_choices} hint="Weekly events repeat at the same time here. Other parts of this bot use it too." />
        </Form>
      </Tab>
    </Tabs>

    <Window id="event" title="Event">
      {(row) => (
        <>
          <Text title>{row.title}</Text>
          <Section title="When" fact><Text format="datetime" zone={row.zone}>{row.starts_at}</Text></Section>
          <Text size="sm" tone="muted" when={row.zone_label}>{row.zone_label}</Text>
          <Section title="Where" fact when={row.place}><Text>{row.place}</Text></Section>
          <Section title="Repeats" fact when={row.repeat_line}><Text>{row.repeat_line}</Text></Section>
          <Section title="Host" fact when={row.host_name}><Text>{row.host_name}</Text></Section>
          <Text when={row.details}>{row.details}</Text>
          <Text size="sm">{row.spots_line}</Text>
          <Section>
            <Button action={bot.method("events_signup")} args={{ event: row.id, status: "going" }} label="Going" when={row.can_going} />
            <Button action={bot.method("events_signup")} args={{ event: row.id, status: "maybe" }} label="Maybe" when={row.can_maybe} />
            <Button action={bot.method("events_signup")} args={{ event: row.id, status: "no" }} label="Can't go" when={row.can_no} />
          </Section>

          <Section when={row.can_host}>
            <Button action={bot.method("events_host")} args={{ event: row.id, action: "ping" }} label="Message the people going"
              when={row.can_host} confirm="The bot pings everyone going, in the event's channel. Once every 5 minutes." submit="Send">
              <Text title>Message the people going</Text>
              <Field name="message" label="Message" type="text" multiline max={1500} required />
            </Button>
            <Button action={bot.method("events_host")} args={{ event: row.id, action: "answer" }} label="Add someone" submit="Add them"
              when={row.can_host} confirm="They aren't told. It's as if they pressed the button.">
              <Text title>Add someone to {row.title}</Text>
              <Field name="events_member" label="Member" type="member" required />
              <Field name="status" label="Answer" type="select" default="going" choices={[
                { label: "Going", value: "going" }, { label: "Maybe", value: "maybe" }, { label: "Can't go", value: "no" }]} />
            </Button>
          </Section>

          <Section title="Who's going">
            <Table of={bot.data("events_people", { event: row.id }).rows} paged limit={50}
              columns={[
                { key: "name", label: "Member", avatar: "avatar" },
                { key: "status", label: "Answer", tag: "tone" },
                { key: "at", label: "Answered", format: "relative" },
              ]}
              empty="Nobody has answered yet." />
          </Section>

          <Section title="Change it" fold when={row.can_edit}>
            <Form action={bot.method("events_save")} args={{ event: row.id }} submit="Save changes">
              <Field name="title" label="Name" type="text" max={100} required default={row.title} />
              <Field name="events_start" label="Starts" type="datetime" required default={row.start_iso} zone={row.zone} />
              <Field name="events_length" label="How long" type="duration" min={900000} max={86400000} default={row.length} />
              <Field name="place" label="Where" type="text" max={100} default={row.place} />
              <Field name="details" label="Details" type="text" multiline max={1000} default={row.details} />
              <Field name="spots" label="Spots" type="number" min={1} max={1000} default={row.spots} />
            </Form>
            <Button action={bot.method("events_save")} args={{ event: row.id, scope: "all" }} label="Change every week from now on"
              when={row.can_all} confirm="Every week from now on takes the new name, time, length, place and spots. The details stay as they are." submit="Save for every week">
              <Text title>Change {row.title} every week</Text>
              <Field name="title" label="Name" type="text" max={100} required default={row.title} />
              <Field name="events_start" label="Starts" type="datetime" required default={row.start_iso} zone={row.zone} />
              <Field name="events_length" label="How long" type="duration" min={900000} max={86400000} default={row.length} />
              <Field name="place" label="Where" type="text" max={100} default={row.place} />
              <Field name="spots" label="Spots" type="number" min={1} max={1000} default={row.spots} />
            </Button>
          </Section>

          <Section title="Call it off" when={row.can_cancel}>
            <Button action={bot.method("events_cancel")} args={{ event: row.id, what: "stop" }} label="Stop repeating"
              when={row.can_stop} confirm="This one still happens. No more are posted after it.">
              <Text title>Stop {row.title} repeating?</Text>
            </Button>
            <Button action={bot.method("events_cancel")} args={{ event: row.id, what: "this" }} label="Skip this date" tone="danger"
              when={row.can_stop} confirm="Everyone going is told. The next one still happens.">
              <Text title>Skip this date?</Text>
              <Text format="datetime">{row.starts_at}</Text>
              <Text>{row.cancel_line}</Text>
            </Button>
            <Button action={bot.method("events_cancel")} args={{ event: row.id, what: "this" }} label="Call off this event" tone="danger"
              when={row.can_call_off} confirm="Everyone going is told. The card says it's called off.">
              <Text title>Call off {row.title}?</Text>
              <Text>{row.cancel_line}</Text>
            </Button>
            <Button action={bot.method("events_cancel")} args={{ event: row.id, what: "all" }} label="Call off every week" tone="danger"
              when={row.can_stop} confirm="Everyone going is told, and no more are posted.">
              <Text title>Call off {row.title} every week?</Text>
            </Button>
          </Section>
        </>
      )}
    </Window>
  </Page>
);
