import { Page, Section, Text, List, Form, Field, Switch, Button, Message, DiscordLink, bot } from "@camel/ui";

export default (
  <Page title="Server log" access="guildAdmin" refresh="live" order={12}>
    <Text tone="muted">The log itself stays in its channel, and staff read it there.</Text>
    <DiscordLink channel={bot.data("logs_overview").logChannel} label="Open the server log" when={bot.data("logs_overview").logChannel} />

    <Section tone="warning" when={bot.data("logs_overview").unset_line}>
      <Text>{bot.data("logs_overview").unset_line}</Text>
      <Button action={bot.method("logs_settings")} args={{ action: "save", group: "log" }} label="Pick a log channel"
        confirm="Choose one only staff can see." submit="Start logging">
        <Text title>Pick a log channel</Text>
        <Text>Every kind of entry posts there unless you give it its own channel.</Text>
        <Field name="logs_logChannel" label="Server log" type="channel" channelTypes={["text"]} required />
      </Button>
    </Section>

    <Section title="Needs fixing" description={bot.data("logs_overview").problems_hint} when={bot.data("logs_overview").problems}>
      <List of={bot.data("logs_overview").problems}>
        {(problem) => (
          <Section>
            <Text tone="warning">{problem.text}</Text>
            <Text size="sm" format="channel" when={problem.channel}>{problem.channel}</Text>
            <Text tone="muted">{problem.steps}</Text>
          </Section>
        )}
      </List>
    </Section>

    <Section tone="danger" when={bot.data("logs_overview").waiting_line}>
      <Text>{bot.data("logs_overview").waiting_line}</Text>
      <Button action={bot.method("logs_post")} args={{ action: "now" }} label="Post them now" />
    </Section>

    <Section title="Server log" description="Every kind of entry posts here unless you give it its own channel. Only staff should see it."
      when={bot.data("logs_overview").logChannel}>
      <Form action={bot.method("logs_settings")} args={{ action: "save", group: "log" }} submit="Save">
        <Field name="logs_logChannel" label="Channel" type="channel" channelTypes={["text"]}
          default={bot.data("logs_overview").logChannel} required />
      </Form>
      <Text tone="muted">A test entry goes to each channel the log posts in, to check the bot can post there.</Text>
      <Button action={bot.method("logs_post")} args={{ action: "test" }} label="Send a test entry" />
    </Section>

    <Section title="Messages" description="Deleted messages with what they said, and edits with the words before and after.">
      <Switch label="Log deleted messages" hint="A bulk delete is one entry, with a file of the messages."
        value={bot.data("logs_overview").logDeletes} action={bot.method("logs_settings")} args={{ action: "switch", key: "logDeletes" }} />
      <Switch label="Log edited messages" hint="Only when the words change."
        value={bot.data("logs_overview").logEdits} action={bot.method("logs_settings")} args={{ action: "switch", key: "logEdits" }} />
      <Form action={bot.method("logs_settings")} args={{ action: "save", group: "messages" }} submit="Save" when={bot.data("logs_overview").keep_shown}>
        <Field name="post" label="Post in" type="select" default={bot.data("logs_overview").messages_to}
          choices={[{ label: "The server log", value: "log" }, { label: "Its own channel", value: "own" }]} />
        <Field name="logs_messagesChannel" label="Channel" type="channel" channelTypes={["text"]}
          default={bot.data("logs_overview").messagesChannel} showIf={{ key: "post", equals: "own" }} required />
        <Field name="logs_logSkip" label="Channels the log skips" type="channel" multiple max={25}
          default={bot.data("logs_overview").logSkip} hint="Messages deleted or edited there aren't logged." />
        <Field name="logs_keepText" label="Keep message text for" type="duration" min={3600000} max={259200000}
          default={bot.data("logs_overview").keepText} hint="How long the bot keeps what messages say. A message deleted or edited after this isn't logged." />
      </Form>
      <Form action={bot.method("logs_settings")} args={{ action: "save", group: "messages" }} submit="Save" when={bot.data("logs_overview").keep_line}>
        <Field name="post" label="Post in" type="select" default={bot.data("logs_overview").messages_to}
          choices={[{ label: "The server log", value: "log" }, { label: "Its own channel", value: "own" }]} />
        <Field name="logs_messagesChannel" label="Channel" type="channel" channelTypes={["text"]}
          default={bot.data("logs_overview").messagesChannel} showIf={{ key: "post", equals: "own" }} required />
        <Field name="logs_logSkip" label="Channels the log skips" type="channel" multiple max={25}
          default={bot.data("logs_overview").logSkip} hint="Messages deleted or edited there aren't logged." />
      </Form>
      <Text size="sm" tone="muted" when={bot.data("logs_overview").keep_line}>{bot.data("logs_overview").keep_line}</Text>
      <Section title="What it looks like" fold when={bot.data("logs_overview").samples}>
        <Text size="sm" tone="muted">Examples, with you in them.</Text>
        <Message of={bot.data("logs_overview").samples.messages} />
      </Section>
    </Section>

    <Section title="Joins and leaves" description="Who joins and leaves, and how old their accounts are.">
      <Switch label="Log joins and leaves"
        value={bot.data("logs_overview").joins_on} action={bot.method("logs_settings")} args={{ action: "switch", key: "logJoins" }} />
      <Form action={bot.method("logs_settings")} args={{ action: "save", group: "joins" }} submit="Save" when={bot.data("logs_overview").joins_on}>
        <Field name="logJoins" label="What to log" type="select" default={bot.data("logs_overview").logJoins}
          choices={[{ label: "Joins of new accounts", value: "new" }, { label: "Every join and leave", value: "all" }]}
          hint="New accounts are less than a week old." />
        <Field name="post" label="Post in" type="select" default={bot.data("logs_overview").joins_to}
          choices={[{ label: "The server log", value: "log" }, { label: "Its own channel", value: "own" }]} />
        <Field name="logs_joinsChannel" label="Channel" type="channel" channelTypes={["text"]}
          default={bot.data("logs_overview").joinsChannel} showIf={{ key: "post", equals: "own" }} required />
      </Form>
      <Section title="What it looks like" fold when={bot.data("logs_overview").samples}>
        <Text size="sm" tone="muted">An example, with you in it.</Text>
        <Message of={bot.data("logs_overview").samples.joins} />
      </Section>
    </Section>

    <Section title="Roles and staff actions" description="Roles given or taken, and bans, unbans, kicks and timeouts staff make in Discord.">
      <Switch label="Log roles and staff actions" hint="Turning it off also stops bans, unbans, kicks and timeouts."
        value={bot.data("logs_overview").logRoles} action={bot.method("logs_settings")} args={{ action: "switch", key: "logRoles" }} />
      <Form action={bot.method("logs_settings")} args={{ action: "save", group: "roles" }} submit="Save" when={bot.data("logs_overview").logRoles}>
        <Field name="post" label="Post in" type="select" default={bot.data("logs_overview").roles_to}
          choices={[{ label: "The server log", value: "log" }, { label: "Its own channel", value: "own" }]} />
        <Field name="logs_rolesChannel" label="Channel" type="channel" channelTypes={["text"]}
          default={bot.data("logs_overview").rolesChannel} showIf={{ key: "post", equals: "own" }} required />
      </Form>
      <Section title="What it looks like" fold when={bot.data("logs_overview").samples}>
        <Text size="sm" tone="muted">Examples, with you in them.</Text>
        <Message of={bot.data("logs_overview").samples.roles} />
      </Section>
    </Section>

    <Section title="Server changes" description="Changes to channels, roles, permissions and the server itself, and webhooks and bots added.">
      <Switch label="Log server changes"
        value={bot.data("logs_overview").logServer} action={bot.method("logs_settings")} args={{ action: "switch", key: "logServer" }} />
      <Form action={bot.method("logs_settings")} args={{ action: "save", group: "server" }} submit="Save" when={bot.data("logs_overview").logServer}>
        <Field name="post" label="Post in" type="select" default={bot.data("logs_overview").server_to}
          choices={[{ label: "The server log", value: "log" }, { label: "Its own channel", value: "own" }]} />
        <Field name="logs_serverChannel" label="Channel" type="channel" channelTypes={["text"]}
          default={bot.data("logs_overview").serverChannel} showIf={{ key: "post", equals: "own" }} required />
      </Form>
      <Section title="What it looks like" fold when={bot.data("logs_overview").samples}>
        <Text size="sm" tone="muted">An example, with you in it.</Text>
        <Message of={bot.data("logs_overview").samples.server} />
      </Section>
    </Section>

    <Section title="Stop logging" description="The bot stops posting until you pick a log channel again. Your choices on this page stay."
      when={bot.data("logs_overview").logChannel}>
      <Button action={bot.method("logs_settings")} args={{ action: "off" }} label="Stop logging" tone="danger"
        confirm="Nothing is logged until you pick a log channel again." submit="Stop logging">
        <Text title>Stop the server log?</Text>
      </Button>
    </Section>
  </Page>
);
