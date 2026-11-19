import { Page, Section, Text, Stat, Progress, Tabs, Tab, Table, Form, Field, Switch, Button, bot } from "@camel/ui";

export default (
  <Page title="Counting" access="guildAdmin" refresh="live" order={31}>
    <Section title="Start counting" icon="hash" when={bot.data("counting_overview").setup}>
      <Text>Pick the channel where members count. The bot posts how it works there. A channel with no count starts from 1.</Text>
      <Form action={bot.method("counting_channel")} submit="Start counting">
        <Field name="counting_channel" label="Counting channel" type="channel" channelTypes={["text"]} required
          hint="The bot must be able to see the channel, send messages and add reactions there." />
      </Form>
    </Section>

    <Section columns={4} unless={bot.data("counting_overview").setup}>
      <Stat label="The count" value={bot.data("counting_overview").current} format="number" icon="hash"
        hint={bot.data("counting_overview").next_line} />
      <Stat label="Best run" value={bot.data("counting_overview").best} format="number" icon="trophy"
        hint={bot.data("counting_overview").best_line} />
      <Stat label="Saves" value={bot.data("counting_overview").saves} format="number" icon="shield"
        hint={bot.data("counting_overview").saves_line} when={bot.data("counting_overview").saves_on} />
      <Stat label="Counters" value={bot.data("counting_overview").people} format="number" icon="users"
        hint={bot.data("counting_overview").people_line} />
    </Section>
    <Progress label="To the best run" value={bot.data("counting_overview").current} max={bot.data("counting_overview").best}
      hint={bot.data("counting_overview").record_line} icon="target" when={bot.data("counting_overview").chasing} />

    <Tabs unless={bot.data("counting_overview").setup}>
      <Tab title="Rules">
        <Section title="Something needs fixing" tone="warning" when={bot.data("counting_overview").problem_line}>
          <Text>{bot.data("counting_overview").problem_line}</Text>
        </Section>
        <Section title="Where people count">
          <Text format="channel">{bot.data("counting_overview").channel}</Text>
          <Text size="sm" tone="muted" when={bot.data("counting_overview").last_line}>{bot.data("counting_overview").last_line}</Text>
        </Section>
        <Section title="Rules" icon="scroll-text">
          <Switch label="Take turns" hint="Nobody counts twice in a row. Someone else has to count in between."
            value={bot.data("counting_overview").turns} action={bot.method("counting_rule")} args={{ rule: "turns" }} />
          <Switch label="A wrong number starts again from 1" hint="Turn it off and wrong numbers are ignored. The count stays."
            value={bot.data("counting_overview").resets} action={bot.method("counting_rule")} args={{ rule: "resets" }} />
          <Switch label="Saves" hint={bot.data("counting_overview").saves_hint}
            value={bot.data("counting_overview").saves_setting} disabled={bot.data("counting_overview").saves_locked}
            action={bot.method("counting_rule")} args={{ rule: "saves" }} />
          <Switch label="React to right numbers" hint="A check mark on each right number. Records and mistakes always get one."
            value={bot.data("counting_overview").react} action={bot.method("counting_rule")} args={{ rule: "react" }} />
        </Section>
        <Section title="Move counting">
          <Text size="sm" tone="muted">Each channel keeps its own count. A channel with no count starts from 1. Everyone keeps their numbers on the leaderboard.</Text>
          <Form action={bot.method("counting_channel")} submit="Move counting">
            <Field name="counting_channel" label="New counting channel" type="channel" channelTypes={["text"]} required />
          </Form>
        </Section>
        <Section title="Stop counting">
          <Button action={bot.method("counting_channel")} args={{ off: true }} label="Turn counting off" tone="danger"
            confirm="Members can't count until you pick a channel again. The count and leaderboard are kept.">
            <Text title>Turn counting off?</Text>
          </Button>
        </Section>
      </Tab>

      <Tab title="Counters">
        <Table of={bot.data("counting_people").rows} paged limit={25} search="Search by name"
          filters={[{ name: "order", label: "Sort by", choices: [
            { label: "Most numbers", value: "counts" }, { label: "Most mistakes", value: "mistakes" }] }]}
          columns={[
            { key: "place", label: "#", format: "number" },
            { key: "name", label: "Member", avatar: "avatar" },
            { key: "counts", label: "Numbers", format: "number" },
            { key: "mistakes", label: "Mistakes", format: "number" },
            { key: "right", label: "Right answers", format: "percent" },
          ]}
          empty="No counters match this view. Numbers members type in the counting channel show up here." />
      </Tab>

      <Tab title="Fix the count">
        <Text>Use this when the count is wrong, like after the bot was offline. Anyone can count next.</Text>
        <Button action={bot.method("counting_set")} label="Set the count" confirm="The best run never goes down. A number above it becomes the new best."
          submit="Set the count">
          <Text title>Set the count</Text>
          <Text>{bot.data("counting_overview").set_line}</Text>
          <Field name="number" label="The last number counted" type="number" min={0} max={10000000} required
            default={bot.data("counting_overview").current} />
        </Button>
        <Section title="Start over">
          <Button action={bot.method("counting_set")} args={{ number: 0 }} label="Start again from 1" tone="danger"
            confirm="The count goes back to 0, so the next number is 1. The best run and the leaderboard stay.">
            <Text title>Start the count again?</Text>
          </Button>
        </Section>
      </Tab>
    </Tabs>
  </Page>
);
