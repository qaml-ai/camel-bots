import { Page, Section, Text, Stat, Tabs, Tab, Table, List, Chart, Form, Field, FieldList, Switch, Button, Tag, Message, bot } from "@camel/ui";

export default (
  <Page title="Welcome" access="guildAdmin" refresh="live" order={12}>
    <Section columns={4}>
      <Stat label="Joined this week" value={bot.data("welcome_overview").joined} format="number" icon="user-plus" />
      <Stat label="Welcomed" value={bot.data("welcome_overview").welcomed} format="number" icon="party-popper" />
      <Stat label="Left" value={bot.data("welcome_overview").left} format="number" icon="user-minus" />
      <Stat label="Waiting for a card" value={bot.data("welcome_overview").waiting} format="number" icon="hourglass"
        hint={bot.data("welcome_overview").waiting_hint} />
    </Section>

    <Section title="Is it working?" icon="circle-check" fold when={bot.data("welcome_overview").all_ok}>
      <Text>{bot.data("welcome_overview").all_ok_line}</Text>
      <List of={bot.data("welcome_overview").checks}>
        {(row) => (
          <Section>
            <Tag text={row.tag} tone={row.tone} />
            <Text>{row.text}</Text>
            <Text format="channel" when={row.channel}>{row.channel}</Text>
          </Section>
        )}
      </List>
    </Section>
    <Section title="Is it working?" icon="triangle-alert" unless={bot.data("welcome_overview").all_ok}>
      <List of={bot.data("welcome_overview").checks}>
        {(row) => (
          <Section>
            <Tag text={row.tag} tone={row.tone} />
            <Text>{row.text}</Text>
            <Text format="channel" when={row.channel}>{row.channel}</Text>
          </Section>
        )}
      </List>
    </Section>

    <Tabs>
      <Tab title="Welcome card">
        <Section title="Welcome card">
          <Form action={bot.method("welcome_save")} args={{ part: "card" }} submit="Save">
            <Field name="welcome_channel" label="Post welcomes in" type="channel" channelTypes={["text", "announcement"]}
              default={bot.data("welcome_overview").channel} hint="Leave it empty to use the server's system channel. The bot must be added there." />
            <Field name="welcome_emoji" label="Emoji" type="emoji" default={bot.data("welcome_overview").emoji} hint="Shown before the title. Leave it empty for none." />
            <Field name="title" label="Title" type="text" max={100} required default={bot.data("welcome_overview").title}
              hint="{server} puts the server's name in. {name} is the new member's name." />
            <Field name="message" label="Message" type="text" multiline max={1000} required default={bot.data("welcome_overview").message}
              hint="{user} pings them. {name} is their name, {server} the server's, {count} how many members, {nth} like 120th." />
            <Field name="welcome_color" label="Card colour" type="color" default={bot.data("welcome_overview").color} />
            <Field name="picture" label="Picture or GIF" type="text" max={300} default={bot.data("welcome_overview").picture}
              hint="A link ending in .png, .jpg, .gif or .webp, shown under the words. Discord file links stop working after a day." />
            <Message live of={bot.data("welcome_preview", { kind: "welcome" }).card} />
          </Form>
          <Text size="sm" tone="muted">It uses your saved settings. Save first if you changed something.</Text>
          <Button action={bot.method("welcome_send")} args={{ what: "test" }} label="Send a test"
            confirm="It posts a test welcome with you as the new member, and deletes it after a minute.">
            <Text title>Send a test welcome?</Text>
            <Text>{bot.data("welcome_overview").test_line}</Text>
          </Button>
        </Section>
        <Section title="Welcome DM" when={bot.data("welcome_overview").has_dm}>
          <Switch label="Also DM new members" hint="Each new member also gets the welcome in a DM. Some people have DMs from servers off."
            value={bot.data("welcome_overview").dm} action={bot.method("welcome_save")} args={{ part: "dmOn" }} />
          <Text tone="muted" when={bot.data("welcome_overview").dm_line}>{bot.data("welcome_overview").dm_line}</Text>
          <Form action={bot.method("welcome_save")} args={{ part: "dm" }} submit="Save">
            <Field name="dm_message" label="DM words" type="text" multiline max={1000} required default={bot.data("welcome_overview").dm_message}
              hint="{name}, {server} and {count} fill in." />
          </Form>
        </Section>

        <Section title="When and how">
          <Form action={bot.method("welcome_save")} args={{ part: "when" }} submit="Save">
            <Field name="when" label="Welcome them" type="select" default={bot.data("welcome_overview").when}
              choices={bot.data("welcome_overview").when_choices} />
          </Form>
          <Switch label="Say hi button" hint="Members press it to greet a newcomer. It adds their name to the card, with no ping."
            value={bot.data("welcome_overview").say_hi} action={bot.method("welcome_save")} args={{ part: "sayHi" }} />
          <Switch label="Check names first" hint="Leaves rude names and ads out of welcomes. An AI check, about 2 credits for 1,000 joins."
            value={bot.data("welcome_overview").check_names} action={bot.method("welcome_save")} args={{ part: "checkNames" }} />
        </Section>
      </Tab>

      <Tab title="Roles">
        <Text tone="muted" when={bot.data("welcome_overview").roles_line}>{bot.data("welcome_overview").roles_line}</Text>
        <Form action={bot.method("welcome_save")} args={{ part: "roles" }} submit="Save">
          <Field name="welcome_roles" label="Roles for everyone who joins" type="role" multiple max={5}
            default={bot.data("welcome_overview").roles} hint="Bots don't get them. Never pick a role that opens the server when it verifies people." />
          <Field name="welcome_delay" label="Wait before giving them" type="duration" min={0} max={604800000}
            default={bot.data("welcome_overview").delay} hint="0 gives the roles right away. Wait 10 minutes if new people must read the rules first." />
          <Field name="welcome_bot_roles" label="Roles for bots that join" type="role" multiple max={3}
            default={bot.data("welcome_overview").bot_roles} hint="Apps that join get these, and no welcome." />
        </Form>
        <Section title="Agreeing to the rules" unless={bot.data("welcome_overview").verifies}>
          <Form action={bot.method("welcome_save")} args={{ part: "agree" }} submit="Save">
            <Field name="welcome_agree_role" label="Role for agreeing" type="role" default={bot.data("welcome_overview").agree_role}
              hint="Given when someone presses I agree on the rules. Leave it empty and agreeing just says thanks." />
          </Form>
        </Section>
        <Text tone="muted" when={bot.data("welcome_overview").menus_line}>{bot.data("welcome_overview").menus_line}</Text>
      </Tab>

      <Tab title="Start here">
        <Section title="Start here card">
          <Text tone="muted">A card to pin where new people land: your words, where to go first, and the rules with an I agree button.</Text>
          <Form action={bot.method("welcome_guide")} submit="Save">
            <Field name="start_text" label="Words" type="text" multiline max={500} required default={bot.data("welcome_overview").start_text}
              hint="{server} fills in." />
            <FieldList name="welcome_guide" label="Where to go first" add="Add a channel" max={5}
              default={bot.data("welcome_overview").guide} hint="Shown on welcome cards too.">
              <Field name="channel" label="Channel" type="channel" channelTypes={["text", "announcement", "forum", "voice"]} required />
              <Field name="note" label="What it's for" type="text" max={80} />
            </FieldList>
            <FieldList name="welcome_rules" label="Rules" add="Add a rule" max={15} default={bot.data("welcome_overview").rules}
              hint="One rule a row. Drag to reorder.">
              <Field name="text" label="Rule" type="text" max={200} required />
            </FieldList>
            <Field name="discord_page" label="Also point to" type="select" default={bot.data("welcome_overview").discord_page} choices={[
              { label: "Nothing more", value: "none" }, { label: "Channels & Roles", value: "customize" },
              { label: "Browse Channels", value: "browse" }, { label: "Server Guide", value: "guide" }]} />
            <Message live of={bot.data("welcome_start_preview").card} />
          </Form>
          <Text size="sm" tone="muted">Rules show when someone presses Rules.</Text>
          <Text size="sm" tone="muted">{bot.data("welcome_overview").start_line}</Text>
          <Button action={bot.method("welcome_send")} args={{ what: "start" }} label="Post the Start here card" submit="Post it"
            confirm="The bot posts the card in the channel you pick. Pin it in that channel yourself, so new people see it first. Posting it again replaces the old one.">
            <Text title>Post the Start here card</Text>
            <Field name="welcome_post_channel" label="Post it in" type="channel" channelTypes={["text", "announcement"]} required />
          </Button>
        </Section>
      </Tab>

      <Tab title="Goodbye and log">
        <Switch label="Goodbye messages" hint="Says so when someone leaves. Discord can't tell a ban from a leave."
          value={bot.data("welcome_overview").goodbye} action={bot.method("welcome_save")} args={{ part: "goodbyeOn" }} />
        <Form action={bot.method("welcome_save")} args={{ part: "goodbye" }} submit="Save">
          <Field name="welcome_goodbye_channel" label="Post goodbyes in" type="channel" channelTypes={["text", "announcement"]}
            default={bot.data("welcome_overview").goodbye_channel} hint="Leave it empty to use the welcome channel." />
          <Field name="goodbye_message" label="Goodbye message" type="text" max={300} required
            default={bot.data("welcome_overview").goodbye_message} hint="{name} and {count} fill in." />
          <Message live of={bot.data("welcome_preview", { kind: "goodbye" }).card} />
        </Form>
        <Section title="Join log for staff">
          <Form action={bot.method("welcome_save")} args={{ part: "log" }} submit="Save">
            <Field name="welcome_log_channel" label="Join log" type="channel" channelTypes={["text"]} default={bot.data("welcome_overview").log_channel}
              hint="Arrivals, account ages, hidden names and waves, once a minute at most. Leave it empty to turn it off." />
          </Form>
        </Section>
      </Tab>

      <Tab title="People" count={bot.data("welcome_overview").hidden}>
        <Chart of={bot.data("welcome_overview").days} kind="bar" x="day" y={["joined", "left"]} names={{ joined: "Joined", left: "Left" }}
          label="The last 7 days" />
        <Table of={bot.data("welcome_people").rows} paged limit={25} search="Search by name"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everyone", value: "all" }, { label: "Welcomed", value: "welcomed" }, { label: "Name hidden", value: "hidden" },
            { label: "Waiting", value: "waiting" }, { label: "Left", value: "left" }] }]}
          columns={[
            { key: "name", label: "Member", avatar: "avatar" },
            { key: "joined_at", label: "Joined", format: "relative" },
            { key: "status", label: "Status", tag: "tone" },
            { key: "roles_line", label: "Roles" },
          ]}
          empty="Nobody joined in the last 7 days. Joins are kept for 7 days.">
          {(row) => (
            <Button action={bot.method("welcome_send")} args={{ what: "name", member: row.user_id }} label="Welcome them by name"
              when={row.can_name} confirm="The check hid their name. This posts a welcome with it.">
              <Text title>Welcome {row.name} by name?</Text>
            </Button>
          )}
        </Table>
      </Tab>
    </Tabs>
  </Page>
);
