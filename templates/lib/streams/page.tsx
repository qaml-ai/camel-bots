import { Page, Section, Text, Stat, Tabs, Tab, Table, List, Form, Field, Button, Person, Tag, DiscordLink, Message, Window, bot } from "@camel/ui";

export default (
  <Page title="Stream alerts" access="guildAdmin" refresh="live" order={50}>
    <Section columns={4}>
      <Stat label="Following" value={bot.data("streams_overview").own} hint={bot.data("streams_overview").own_hint} format="number" />
      <Stat label="Live now" value={bot.data("streams_overview").live} format="number" />
      <Stat label="Members' channels" value={bot.data("streams_overview").members} hint={bot.data("streams_overview").members_hint} format="number" />
      <Stat label="Channels with a problem" value={bot.data("streams_overview").own_trouble} format="number" />
    </Section>

    <Section title="Needs a look" when={bot.data("streams_overview").notices}>
      <List of={bot.data("streams_overview").notices}>
        {(row) => (
          <Section>
            <Text tone="warning">{row.line}</Text>
            <Text size="sm" tone="muted" format="channel" when={row.channel_id}>{row.channel_id}</Text>
            <Button action={bot.method("streams_run")} args={{ action: "test" }} label="Test alert" when={row.can_test}
              confirm="A sample alert posts in the alerts channel. Nobody is pinged.">
              <Text title>Send a test alert?</Text>
            </Button>
          </Section>
        )}
      </List>
    </Section>

    <Section title="Live now" when={bot.data("streams_overview").live}>
      <List of={bot.data("streams_overview").live_now} columns={2}>
        {(row) => (
          <Section>
            <Person name={row.name} detail={row.detail} />
            <Tag text="LIVE" tone="danger" />
            <Text size="sm" tone="muted">{row.live_line}</Text>
            <Text quote when={row.title}>{row.title}</Text>
            <Text size="sm" tone="muted" when={row.game}>{row.game}</Text>
            <DiscordLink channel={row.alert_channel} message={row.alert_id} label="Open the alert" when={row.alert_id} />
          </Section>
        )}
      </List>
    </Section>

    <Tabs>
      <Tab title="Channels" count={bot.data("streams_overview").own_trouble}>
        <Button action={bot.method("streams_add")} label="Add channels" submit="Add channels" disabled={bot.data("streams_overview").full}
          confirm="The bot posts an alert when they go live or post a video.">
          <Text title>Add channels</Text>
          <Field name="links" label="Twitch or YouTube channels" type="text" multiline max={1500} required
            hint="One a line, up to 10. A Twitch name works too. For YouTube, the channel's link." />
          <Field name="streams_where" label="Post their alerts in" type="channel" channelTypes={["text", "announcement"]}
            hint="Leave it empty for the alerts channel." />
          <Field name="streams_ping" label="Ping for these" type="role" hint="Leave it empty for the server's ping role." />
        </Button>
        <Text size="sm" tone="muted" when={bot.data("streams_overview").room_line}>{bot.data("streams_overview").room_line}</Text>
        <Table of={bot.data("streams_channels", { scope: "server" }).rows} paged limit={25} opens="channel" search="Search by name"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everything", value: "all" }, { label: "Twitch", value: "twitch" },
            { label: "YouTube", value: "youtube" }, { label: "Needs a look", value: "trouble" }] }]}
          columns={[
            { key: "name", label: "Channel" },
            { key: "status", label: "Status", tag: "status_tone" },
            { key: "last_at", label: "Last alert", format: "relative" },
            { key: "post_channel", label: "Posts in", format: "channel" },
            { key: "ping_role", label: "Pings", format: "role" },
            { key: "platform_name", label: "Platform" },
          ]}
          empty="No channels yet. Press Add channels to follow a Twitch or YouTube channel." />
      </Tab>

      <Tab title="Members" count={bot.data("streams_overview").held}>
        <Text tone="muted" when={bot.data("streams_overview").members_line}>{bot.data("streams_overview").members_line}</Text>
        <Table of={bot.data("streams_channels", { scope: "members" }).rows} paged limit={25} opens="member" search="Search by name"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everyone", value: "all" }, { label: "Held back", value: "held" }, { label: "Blocked", value: "blocked" }] }]}
          columns={[
            { key: "member", label: "Member", format: "user" },
            { key: "status", label: "Status", tag: "status_tone" },
            { key: "name", label: "Twitch channel" },
            { key: "last_at", label: "Last alert", format: "relative" },
          ]}
          empty="No member has linked a channel." />
      </Tab>

      <Tab title="History">
        <List of={bot.data("streams_history").rows} paged limit={25} search="Search by name or title"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everything", value: "all" }, { label: "Go-lives", value: "lives" }, { label: "Videos", value: "videos" },
            { label: "Held back", value: "held" }, { label: "Problems", value: "problems" }] }]}
          empty="Nothing yet. Each go-live, video and problem is listed here.">
          {(row) => (
            <Section>
              <Person name={row.name} detail={row.detail} time={row.at} />
              <Tag text={row.tag} tone={row.tone} />
              <Text quote when={row.title}>{row.title}</Text>
              <Text size="sm" tone="muted">{row.line}</Text>
              <Text size="sm" format="channel" when={row.channel_id}>{row.channel_id}</Text>
              <DiscordLink channel={row.alert_channel} message={row.alert_id} label="Open the alert" when={row.alert_id} />
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Settings">
        <Section title="Alerts">
          <Form action={bot.method("streams_settings")} args={{ part: "alerts" }} submit="Save">
            <Field name="streams_channel" label="Alerts channel" type="channel" channelTypes={["text", "announcement"]}
              default={bot.data("streams_overview").settings.channel}
              hint="Where alerts go. Leave it empty for the server's system channel. In an announcement channel, press Publish on an alert to send it on." />
            <Field name="pingMode" label="Who gets pinged" type="select" default={bot.data("streams_overview").ping_mode}
              choices={[{ label: "A role", value: "role" }, { label: "No role", value: "none" }]} />
            <Field name="streams_ping_role" label="Ping role" type="role" showIf={{ key: "pingMode", equals: "role" }}
              default={bot.data("streams_overview").settings.pingRole}
              hint="Pinged by each alert. Members add or drop it with Notify me. It must allow anyone to @mention it." />
            <Field name="liveMessage" label="Live message" type="text" max={300} default={bot.data("streams_overview").settings.liveMessage}
              hint="The line above each live alert. {name} is the channel, {ping} the ping role, {platform} Twitch. You can also use {title} and {game}. Words between ** show in bold." />
            <Field name="videoMessage" label="New video message" type="text" max={300} default={bot.data("streams_overview").settings.videoMessage}
              hint="The line above each new video. The video's link goes under it." />
            <Field name="ended" label="When a stream ends" type="select" default={bot.data("streams_overview").settings.ended}
              choices={[{ label: "Show it ended, with the replay", value: "edit" }, { label: "Delete the alert", value: "delete" },
                { label: "Leave it as it was", value: "keep" }]} />
            <Field name="streams_quiet_for" label="Ping again only after" type="duration" min={0} max={86400000}
              default={bot.data("streams_overview").settings.quietFor}
              hint="A channel that goes live or posts again sooner gets its alert without the ping." />
            <Field name="shorts" label="YouTube Shorts" type="boolean" default={bot.data("streams_overview").settings.shorts}
              hint="Post Shorts too, not only videos." />
            <Message of={bot.data("streams_preview").preview} live />
          </Form>
          <Text tone="muted" when={bot.data("streams_overview").own_ping_line}>{bot.data("streams_overview").own_ping_line}</Text>
          <Text tone="muted" when={bot.data("streams_overview").role_line}>{bot.data("streams_overview").role_line}</Text>
          <Button action={bot.method("streams_run")} args={{ action: "make_role" }} label="Make a ping role"
            when={bot.data("streams_overview").can_make_role} confirm="The bot makes a Stream pings role and pings it with each alert.">
            <Text title>Make a ping role?</Text>
          </Button>
          <Button action={bot.method("streams_run")} args={{ action: "test" }} label="Test alert"
            confirm="A sample alert posts in the alerts channel. Nobody is pinged.">
            <Text title>Send a test alert?</Text>
          </Button>
        </Section>

        <Section title="Members' channels" when={bot.data("streams_overview").twitch_on}>
          <Form action={bot.method("streams_settings")} args={{ part: "members" }} submit="Save">
            <Field name="memberAdds" label="Members link their own" type="boolean" default={bot.data("streams_overview").settings.memberAdds}
              hint="Members link their own Twitch channel from the panel. A code in their Twitch bio proves it's theirs." />
            <Field name="streams_member_channel" label="Members' alerts channel" type="channel" channelTypes={["text", "announcement"]}
              showIf={{ key: "memberAdds", equals: true }} default={bot.data("streams_overview").settings.memberChannel}
              hint="Self-promo usually lives apart from the creator's announcements. Leave it empty for the alerts channel." />
            <Field name="memberTopic" label="Only members' streams about" type="text" max={200} showIf={{ key: "memberAdds", equals: true }}
              default={bot.data("streams_overview").settings.memberTopic}
              hint='In plain words, like "Minecraft on our server". Leave it empty to post every stream. The AI checks each title and game.' />
            <Field name="memberMature" label="Members' 18+ streams" type="boolean" showIf={{ key: "memberAdds", equals: true }}
              default={bot.data("streams_overview").settings.memberMature} hint="Post members' streams that Twitch marks for mature audiences." />
          </Form>
          <Section title="Who may link their own" fact when={bot.data("streams_overview").member_role}>
            <Text format="role">{bot.data("streams_overview").member_role}</Text>
          </Section>
          <Section title="Who may link their own" fact when={bot.data("streams_overview").member_role_anyone}>
            <Text>Anyone</Text>
          </Section>
          <Text size="sm" tone="muted" when={bot.data("streams_overview").member_adds}>Change this with the bot's settings command in Discord, which also allows Twitch subscriber and booster roles.</Text>
          <Text tone="muted" when={bot.data("streams_overview").panel_line}>{bot.data("streams_overview").panel_line}</Text>
        </Section>
      </Tab>
    </Tabs>

    <Window id="channel" title="Channel">
      {(row) => (
        <Section>
          <Person name={row.name} detail={row.handle_line} />
          <Text tone="warning" when={row.trouble_line}>{row.trouble_line}</Text>
          <Section title="Status" fact>
            <Tag text={row.status} tone={row.status_tone} />
          </Section>
          <Section title="Posts in" fact when={row.post_channel}>
            <Text format="channel">{row.post_channel}</Text>
          </Section>
          <Section title="Pings" fact when={row.ping_role}>
            <Text format="role">{row.ping_role}</Text>
          </Section>
          <Section title="Last alert" fact when={row.last_at}>
            <Text format="relative">{row.last_at}</Text>
          </Section>
          <Form action={bot.method("streams_edit")} args={{ id: row.id }} submit="Save">
            <Field name="streams_where" label="Its own channel" type="channel" channelTypes={["text", "announcement"]}
              default={bot.data("streams_preview", { id: row.id }).post_channel} hint="Leave it empty for the alerts channel." />
            <Field name="streams_ping" label="Its own ping role" type="role" default={bot.data("streams_preview", { id: row.id }).ping_role}
              hint="Leave it empty for the server's ping role." />
            <Field name="message" label="Message" type="text" max={300} default={bot.data("streams_preview", { id: row.id }).message}
              hint={row.message_hint} />
            <Message of={bot.data("streams_preview", { id: row.id }).preview} live />
          </Form>
          <Section title="The last alert" when={bot.data("streams_preview", { id: row.id }).last}>
            <Message of={bot.data("streams_preview", { id: row.id }).last} />
            <DiscordLink channel={row.alert_channel} message={row.alert_id} label="Open the alert" when={row.alert_id} />
          </Section>
          <Text size="sm" tone="muted" when={bot.data("streams_preview", { id: row.id }).last_line}>{bot.data("streams_preview", { id: row.id }).last_line}</Text>
          <Section title="Remove channel">
            <Button action={bot.method("streams_remove")} args={{ id: row.id }} label="Remove" tone="danger"
              confirm="Its alerts stop in this server.">
              <Text title>Remove {row.name}?</Text>
              <Text>Alerts already posted stay up.</Text>
            </Button>
          </Section>
        </Section>
      )}
    </Window>

    <Window id="member" title="Member's channel">
      {(row) => (
        <Section>
          <Person name={row.name} detail={row.handle_line} />
          <Text tone="warning" when={row.held_line}>{row.held_line}</Text>
          <Text quote when={row.held_title}>{row.held_title}</Text>
          <Text size="sm" tone="muted" when={row.held_title_line}>{row.held_title_line}</Text>
          <Text tone="muted" when={row.blocked_line}>{row.blocked_line}</Text>
          <Text tone="warning" when={row.trouble_line}>{row.trouble_line}</Text>
          <Section title="Status" fact>
            <Tag text={row.status} tone={row.status_tone} />
          </Section>
          <Section title="Member" fact>
            <Text>{row.member}</Text>
          </Section>
          <Section title="Posts in" fact when={row.post_channel}>
            <Text format="channel">{row.post_channel}</Text>
          </Section>
          <Section title="Last alert" fact when={row.last_at}>
            <Text format="relative">{row.last_at}</Text>
          </Section>
          <DiscordLink user={row.member_id} label="Open their profile" />
          <Button action={bot.method("streams_remove")} args={{ id: row.id }} label="Remove and block" tone="danger"
            when={!row.blocked} confirm="Their alerts stop, and they can't link it again here.">
            <Text title>Remove {row.name}?</Text>
            <Text>Alerts already posted stay up.</Text>
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
