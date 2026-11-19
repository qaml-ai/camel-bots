import { Page, Section, Text, Stat, Tabs, Tab, Table, List, Form, Field, Switch, Button, DiscordLink, Window, Message, bot } from "@camel/ui";

export default (
  <Page title="Announcements" access="guildAdmin" refresh="live" order={40}>
    <Section columns={4}>
      <Stat label="Scheduled" value={bot.data("announce_overview").scheduled} format="number" icon="calendar" />
      <Stat label="Repeating" value={bot.data("announce_overview").repeating} format="number" icon="clock" />
      <Stat label="Sent in 30 days" value={bot.data("announce_overview").sent} format="number" icon="megaphone" />
      <Stat label="On the ping list" value={bot.data("announce_overview").ping_list} format="number" icon="bell"
        hint="Pressed Ping me." />
    </Section>

    <Section title="These didn't go out" when={bot.data("announce_overview").attention}>
      <List of={bot.data("announce_overview").attention_rows} opens="post" when={bot.data("announce_overview").attention_rows}>
        {(row) => (
          <Section>
            <Text>{row.name}</Text>
            <Text size="sm" tone="danger">{row.reason_line}</Text>
            <Button action={bot.method("announce_act")} args={{ post: row.id, what: "resume" }} label="Try again" when={row.can_resume} />
            <Button action={bot.method("announce_act")} args={{ post: row.id, what: "now" }} label="Post it now" when={row.can_now} />
          </Section>
        )}
      </List>
      <List of={bot.data("announce_overview").problem_rows} when={bot.data("announce_overview").problem_count}>
        {(row) => (
          <Section>
            <Text>{row.name}</Text>
            <Text size="sm" tone="danger">{row.reason_line}</Text>
            <Text size="sm" format="channel" when={row.channel}>{row.channel}</Text>
          </Section>
        )}
      </List>
    </Section>

    <Tabs>
      <Tab title="Coming up" count={bot.data("announce_overview").attention}>
        <Table of={bot.data("announce_posts", { view: "coming" }).rows} paged limit={25} opens="post" search="Search posts"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everything", value: "all" }, { label: "Repeating", value: "repeating" },
            { label: "Once", value: "once" }, { label: "Switched off", value: "paused" }] }]}
          columns={[
            { key: "name", label: "Post" },
            { key: "state", label: "State", tag: "tone" },
            { key: "next_at", label: "Next", format: "datetime", zone: bot.data("announce_posts", { view: "coming" }).zone },
            { key: "repeat_short", label: "Repeats" },
            { key: "channel_id", label: "Channel", format: "channel" },
          ]}
          empty="Nothing scheduled yet. Write one in the Write a post tab.">
          {(row) => <Switch label="On" value={row.on} action={bot.method("announce_act")} args={{ post: row.id, what: "on" }} when={row.can_switch} />}
        </Table>
      </Tab>

      <Tab title="Write a post">
        <Text tone="muted">{bot.data("announce_overview").zone_line}</Text>
        <Form action={bot.method("announce_save")} submit="Post or schedule it">
          <Field name="announce_channel" label="Post in" type="channel" channelTypes={["text", "announcement"]} required
            default={bot.data("announce_overview").post_channel} />
          <Field name="title" label="Title" type="text" max={200} />
          <Field name="text" label="Message" type="text" multiline max={3000} required
            hint="{date}, {time} and {count} fill in when it goes out." />
          <Field name="picture" label="Picture link" type="text" max={500} hint="A link to a picture or GIF, shown under the words." />
          <Field name="when" label="When" type="select" default="now" hint="Post it now sends it as soon as you press the button." choices={[{ label: "Post it now", value: "now" }, { label: "Once, later", value: "once" }, { label: "Every day", value: "daily" }, { label: "Every weekday", value: "weekdays" }, { label: "Every week", value: "weekly" }, { label: "Every other week", value: "fortnightly" }, { label: "Every month", value: "monthly" }, { label: "Every few hours", value: "hours" }]} />
          <Field name="announce_at" label="Date and time" type="datetime" showIf={{ key: "when", equals: "once" }} required
            zone={bot.data("announce_overview").zone} hint="It posts at that moment." />
          <Field name="announce_days" label="On" type="select" multiple max={7} choices={[{ label: "Monday", value: "1" }, { label: "Tuesday", value: "2" }, { label: "Wednesday", value: "3" }, { label: "Thursday", value: "4" }, { label: "Friday", value: "5" }, { label: "Saturday", value: "6" }, { label: "Sunday", value: "0" }]}
            showIf={{ key: "when", equals: ["weekly", "fortnightly"] }} required />
          <Field name="day" label="Day of the month" type="number" min={1} max={31} default={1}
            showIf={{ key: "when", equals: "monthly" }} hint="31 means the last day in shorter months." />
          <Field name="hours" label="Every" type="select" default="6" showIf={{ key: "when", equals: "hours" }} choices={[
            { label: "2 hours", value: "2" }, { label: "3 hours", value: "3" }, { label: "4 hours", value: "4" },
            { label: "6 hours", value: "6" }, { label: "8 hours", value: "8" }, { label: "12 hours", value: "12" }]} />
          <Field name="announce_time" label="At" type="time" default="09:00"
            showIf={{ key: "when", equals: ["daily", "weekdays", "weekly", "fortnightly", "monthly"] }} required />
          <Field name="zone" label="Time zone" type="select" default={bot.data("announce_overview").zone}
            choices={bot.data("announce_overview").zone_choices}
            showIf={{ key: "when", equals: ["daily", "weekdays", "weekly", "fortnightly", "monthly"] }} />
          <Field name="ping_list" label="Ping people who asked" type="boolean" default={true}
            hint="Members who pressed Ping me get a ping when it goes out." />
          <Message live of={bot.data("announce_preview").card} />
        </Form>
      </Tab>

      <Tab title="Sent">
        <Table of={bot.data("announce_posts", { view: "sent" }).rows} paged limit={25} opens="post" search="Search posts"
          columns={[
            { key: "name", label: "Post" },
            { key: "last_at", label: "Sent", format: "relative" },
            { key: "last_channel_id", label: "Channel", format: "channel" },
            { key: "posts", label: "Times sent", format: "number" },
          ]}
          empty="Nothing sent in the last 30 days." />
      </Tab>

      <Tab title="Settings">
        <Section title="Buttons and reminders">
          <Switch label="Ping me button" hint="A 🔔 button on posts that ping the list. Members who press it join the list."
            value={bot.data("announce_overview").ping_list_on} action={bot.method("announce_settings")} args={{ key: "pingList" }} />
          <Switch label="Members' reminders" hint={bot.data("announce_overview").reminders_hint}
            value={bot.data("announce_overview").reminders_on} action={bot.method("announce_settings")} args={{ key: "reminders" }} />
        </Section>
        <Form action={bot.method("announce_settings")} args={{ key: "form" }} submit="Save">
          <Field name="announce_post_channel" label="Posts channel" type="channel" channelTypes={["text", "announcement"]}
            default={bot.data("announce_overview").post_channel} hint="Where new posts go unless you pick another." />
          <Field name="announce_alert_channel" label="Staff alerts" type="channel" channelTypes={["text"]}
            default={bot.data("announce_overview").alert_channel} hint="Where the bot says a post couldn't go out. Without one, failed posts only show here." />
          <Field name="announce_reminder_channel" label="Reminders channel" type="channel" channelTypes={["text"]}
            default={bot.data("announce_overview").reminder_channel} hint="Used when a reminder can't go where it was set." />
          <Field name="style" label="Look" type="select" default={bot.data("announce_overview").style} choices={[
            { label: "A card with a coloured bar", value: "card" }, { label: "A plain message", value: "plain" }]} />
          <Field name="announce_color" label="Card colour" type="color" default={bot.data("announce_overview").color}
            showIf={{ key: "style", equals: "card" }} />
          <Field name="zone" label="Server time zone" type="select" default={bot.data("announce_overview").setup_zone}
            choices={bot.data("announce_overview").setup_zone_choices}
            hint="New posts use it. Posts already scheduled keep their own zone until you change them." />
        </Form>
      </Tab>
    </Tabs>

    <Window id="post" title="Post">
      {(row) => (
        <>
          <Text title>{row.name}</Text>
          <Text size="sm" tone="muted" when={row.status_line}>{row.status_line}</Text>
          <Section title="Next" fact when={row.next_at}><Text format="datetime" zone={row.zone}>{row.next_at}</Text></Section>
          <Text size="sm" tone="muted" when={row.zone_label}>{row.zone_label}</Text>
          <Section title="Repeats" fact when={row.repeat_line}><Text>{row.repeat_line}</Text></Section>
          <Section title="Last sent" fact when={bot.data("announce_post", { post: row.id }).last_message_id}>
            <DiscordLink channel={bot.data("announce_post", { post: row.id }).last_channel_id} message={bot.data("announce_post", { post: row.id }).last_message_id} label="Open it in Discord" />
          </Section>
          <Message of={bot.data("announce_preview", { post: row.id }).card} />
          <Switch label="On" value={row.on} action={bot.method("announce_act")} args={{ post: row.id, what: "on" }} when={row.can_switch} />
          <Section title="Change it" fold when={row.can_edit}>
            <Form action={bot.method("announce_save")} args={{ post: row.id }} submit="Save changes">
              <Field name="announce_channel" label="Post in" type="channel" channelTypes={["text", "announcement"]} required default={bot.data("announce_post", { post: row.id }).channel_id} />
              <Field name="title" label="Title" type="text" max={200} default={bot.data("announce_post", { post: row.id }).title} />
              <Field name="text" label="Message" type="text" multiline max={3000} required default={bot.data("announce_post", { post: row.id }).body} />
              <Field name="picture" label="Picture link" type="text" max={500} default={bot.data("announce_post", { post: row.id }).picture} />
              <Field name="when" label="When" type="select" default={bot.data("announce_post", { post: row.id }).when} choices={[{ label: "Once, later", value: "once" }, { label: "Every day", value: "daily" }, { label: "Every weekday", value: "weekdays" }, { label: "Every week", value: "weekly" }, { label: "Every other week", value: "fortnightly" }, { label: "Every month", value: "monthly" }, { label: "Every few hours", value: "hours" }]} />
              <Field name="announce_at" label="Date and time" type="datetime" default={bot.data("announce_post", { post: row.id }).at_iso} showIf={{ key: "when", equals: "once" }} required
                zone={bot.data("announce_post", { post: row.id }).zone} />
              <Field name="announce_days" label="On" type="select" multiple max={7} choices={[{ label: "Monday", value: "1" }, { label: "Tuesday", value: "2" }, { label: "Wednesday", value: "3" }, { label: "Thursday", value: "4" }, { label: "Friday", value: "5" }, { label: "Saturday", value: "6" }, { label: "Sunday", value: "0" }]} default={bot.data("announce_post", { post: row.id }).days}
                showIf={{ key: "when", equals: ["weekly", "fortnightly"] }} required />
              <Field name="day" label="Day of the month" type="number" min={1} max={31} default={bot.data("announce_post", { post: row.id }).day} showIf={{ key: "when", equals: "monthly" }} />
              <Field name="hours" label="Every" type="select" default={bot.data("announce_post", { post: row.id }).hours} showIf={{ key: "when", equals: "hours" }} choices={[
                { label: "2 hours", value: "2" }, { label: "3 hours", value: "3" }, { label: "4 hours", value: "4" },
                { label: "6 hours", value: "6" }, { label: "8 hours", value: "8" }, { label: "12 hours", value: "12" }]} />
              <Field name="announce_time" label="At" type="time" default={bot.data("announce_post", { post: row.id }).time}
                showIf={{ key: "when", equals: ["daily", "weekdays", "weekly", "fortnightly", "monthly"] }} required />
              <Field name="zone" label="Time zone" type="select" default={bot.data("announce_post", { post: row.id }).zone} choices={bot.data("announce_post", { post: row.id }).zone_choices}
                showIf={{ key: "when", equals: ["daily", "weekdays", "weekly", "fortnightly", "monthly"] }} />
              <Field name="ping_list" label="Ping people who asked" type="boolean" default={bot.data("announce_post", { post: row.id }).ping_list}
                hint="Members who pressed Ping me get a ping when it goes out." />
              <Message live of={bot.data("announce_preview").card} />
            </Form>
          </Section>
          <Button action={bot.method("announce_act")} args={{ post: row.id, what: "now" }} label="Post it now" when={row.can_now}
            confirm="It goes out now. A repeating post that is on still goes out at its next time too.">
            <Text title>Post {row.name} now?</Text>
          </Button>
          <Button action={bot.method("announce_act")} args={{ post: row.id, what: "now" }} label="Post it again" when={row.can_again}
            confirm="It goes out again now. The message it sent stays in the channel.">
            <Text title>Post {row.name} again?</Text>
          </Button>
          <Button action={bot.method("announce_act")} args={{ post: row.id, what: "unsend" }} label="Delete the sent message" tone="danger"
            when={row.can_unsend} confirm="The message comes down from the channel. The post stays here.">
            <Text title>Delete the message it sent?</Text>
          </Button>
          <Button action={bot.method("announce_act")} args={{ post: row.id, what: "delete" }} label="Delete this post" tone="danger"
            when={row.can_delete} confirm="It won't go out again. Messages it already sent stay in the channel.">
            <Text title>Delete {row.name}?</Text>
          </Button>
        </>
      )}
    </Window>
  </Page>
);
