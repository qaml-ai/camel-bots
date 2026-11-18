import { Page, Section, Text, Stat, Progress, Tabs, Tab, Table, Form, Field, Switch, Button, Person, Tag, Window, bot } from "@camel/ui";

export default (
  <Page title="Character" access="guildAdmin" refresh="live" order={40}>
    <Section>
      <Person name={bot.data("character_overview").name} />
      <Text tone="muted">{bot.data("character_overview").one_line}</Text>
      <Tag text={bot.data("character_overview").state} tone={bot.data("character_overview").state_tone} when={bot.data("character_overview").state} />
      <Text tone="muted" when={bot.data("character_overview").state_line}>{bot.data("character_overview").state_line}</Text>
      <Section title="Back" fact when={bot.data("character_overview").back_at}>
        <Text format="relative">{bot.data("character_overview").back_at}</Text>
      </Section>
    </Section>

    <Section columns={4}>
      <Progress label="Replies today" value={bot.data("character_overview").replies_today} max={bot.data("character_overview").replies_cap}
        tone={bot.data("character_overview").replies_tone} format="number" />
      <Stat label="Talked with it this week" value={bot.data("character_overview").people_week} format="number" />
      <Stat label="People it remembers" value={bot.data("character_overview").people_kept} format="number" />
      <Stat label="Notes kept" value={bot.data("character_overview").notes_kept} format="number" />
    </Section>

    <Tabs>
      <Tab title="About">
        <Text tone="muted">This is the same in every server. The bot's owner changes it by asking camel-builder.</Text>
        <Section columns={1}>
          <Section title="Personality" fact>
            <Text>{bot.data("character_overview").personality}</Text>
          </Section>
          <Section title="How it talks" fact>
            <Text>{bot.data("character_overview").speech}</Text>
          </Section>
          <Section title="Likes" fact when={bot.data("character_overview").likes}>
            <Text>{bot.data("character_overview").likes}</Text>
          </Section>
          <Section title="Dislikes" fact when={bot.data("character_overview").dislikes}>
            <Text>{bot.data("character_overview").dislikes}</Text>
          </Section>
          <Section title="What it's told about its past" fact when={bot.data("character_overview").backstory}>
            <Text quote>{bot.data("character_overview").backstory}</Text>
          </Section>
          <Section title="DM chat" fact>
            <Text>{bot.data("character_overview").dm_line}</Text>
          </Section>
        </Section>
      </Tab>

      <Tab title="In this server">
        <Section>
          <Switch label="Memory" name="memory" value={bot.data("character_overview").memory} action={bot.method("character_set")}
            hint="It remembers what people tell it about themselves. Each person can see and clear theirs." />
          <Switch label="Pictures" name="pictures" value={bot.data("character_overview").pictures} action={bot.method("character_set")}
            hint="It makes a picture when someone asks for one. A few a day per person." when={bot.data("character_overview").pictures_shown} />
          <Switch label="Starts conversations" name="starter" value={bot.data("character_overview").starter} action={bot.method("character_set")}
            hint="When its first chat channel has been quiet for hours in the daytime and people are around, it starts a conversation there. Once a day at most." />
        </Section>
        <Section tone="warning" when={bot.data("character_overview").memory_line}>
          <Text>{bot.data("character_overview").memory_line}</Text>
        </Section>
        <Section title="Where it talks">
          <Form action={bot.method("character_set")} submit="Save channels">
            <Field name="character_chatChannels" label="Chat channels" type="channel" multiple max={10}
              default={bot.data("character_overview").chat_channels}
              hint="Here it answers every message, not only the ones for it. Pick a channel made for talking with it. (With the help desk in this bot, its help channels stay the help desk's.)" />
            <Field name="character_quietChannels" label="Quiet channels" type="channel" multiple max={25}
              default={bot.data("character_overview").quiet_channels} hint="It never talks here, even when someone talks to it." />
          </Form>
        </Section>
        <Section title="How it behaves">
          <Form action={bot.method("character_set")} submit="Save how it behaves">
            <Field name="joinIn" label="Joining in" type="select" choices={bot.data("character_overview").join_choices}
              default={bot.data("character_overview").join_in}
              hint="When it may join a conversation by itself. Only in channels where someone talked to it today. Anyone can tell it to stop. Rarely is a few times a day, at most once an hour in a channel. Sometimes is up to 20 times a day." />
            <Field name="content" label="Content" type="select" choices={bot.data("character_overview").content_choices}
              default={bot.data("character_overview").content}
              hint="What it may talk about here. Kid-friendly means no swearing, romance or scary stories. Teen allows mild swearing, spooky stories and romance only in stories, never anything sexual." />
            <Field name="dailyReplies" label="Replies a day" type="number" min={20} max={20000}
              default={bot.data("character_overview").daily_replies}
              hint="The most it answers in this server each day. Then it rests until midnight UTC. This saves the bot's AI budget." />
          </Form>
        </Section>
        <Section title="About this server">
          <Form action={bot.method("character_set")} submit="Save what it knows">
            <Field name="serverNotes" label="What it should know" type="text" multiline max={1000}
              default={bot.data("character_overview").server_notes}
              hint="Facts about this server it can use, like its theme, inside jokes and events. Anyone may hear them." />
          </Form>
        </Section>
      </Tab>

      <Tab title="Memory">
        <Text tone="muted" when={bot.data("character_overview").memories_line}>{bot.data("character_overview").memories_line}</Text>
        <Section tone="warning" when={bot.data("character_overview").memory_line}>
          <Text>{bot.data("character_overview").memory_line}</Text>
        </Section>
        <Table of={bot.data("character_people").rows} paged limit={25} opens="person"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "People it remembers", value: "notes" }, { label: "Memory off for them", value: "off" }] }]}
          columns={[
            { key: "member", label: "Member", format: "user" },
            { key: "notes", label: "Notes", format: "number" },
            { key: "days", label: "Days talked", format: "number" },
            { key: "last_at", label: "Last talked", format: "relative" },
            { key: "memory", label: "Memory", tag: "memory_tone" },
          ]}
          empty="Nobody to show here." />
        <Section tone="danger" when={bot.data("character_overview").notes_kept}>
          <Text>Deletes every note it keeps about people in this server. Members aren't told.</Text>
          <Button action={bot.method("character_forget")} args={{ scope: "server", count: bot.data("character_overview").notes_kept }}
            label="Forget everything in this server" tone="danger"
            confirm="This can't be undone." submit="Forget everything">
            <Text title>Forget everything in this server?</Text>
            <Text>{bot.data("character_overview").forget_line}</Text>
          </Button>
        </Section>
      </Tab>
    </Tabs>

    <Section title="Changes made on this page" fold>
      <Table of={bot.data("character_overview").changes}
        columns={[
          { key: "at", label: "When", format: "relative" },
          { key: "by", label: "By" },
          { key: "what", label: "What" },
          { key: "member", label: "Member", format: "user" },
        ]}
        empty="Nothing was changed on this page yet." />
    </Section>

    <Window id="person" title="Member">
      {(row) => (
        <Section>
          <Person name={row.member} />
          <Section>
            <Section title="Notes" fact>
              <Text format="number">{bot.data("character_person", { member: row.id }).notes}</Text>
            </Section>
            <Section title="First talked" fact when={bot.data("character_person", { member: row.id }).first_at}>
              <Text format="date">{bot.data("character_person", { member: row.id }).first_at}</Text>
            </Section>
            <Section title="Last talked" fact when={bot.data("character_person", { member: row.id }).last_at}>
              <Text format="relative">{bot.data("character_person", { member: row.id }).last_at}</Text>
            </Section>
          </Section>
          <Text tone="muted" when={bot.data("character_person", { member: row.id }).off_line}>{bot.data("character_person", { member: row.id }).off_line}</Text>
          <Text tone="muted" when={bot.data("character_person", { member: row.id }).none_line}>{bot.data("character_person", { member: row.id }).none_line}</Text>
          <Button action={bot.method("character_forget")} args={{ scope: "person", member: row.id, count: bot.data("character_person", { member: row.id }).notes }}
            label="Forget their notes" tone="danger" when={bot.data("character_person", { member: row.id }).notes}
            confirm="This can't be undone." submit="Forget their notes">
            <Text title>Forget their notes?</Text>
            <Text>{bot.data("character_person", { member: row.id }).forget_line}</Text>
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
