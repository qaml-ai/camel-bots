import { Page, Section, Text, Stat, Tabs, Tab, List, Table, Chart, Form, Field, FieldList, Button, Person, Tag, bot } from "@camel/ui";

export default (
  <Page title="Dice" access="guildAdmin" refresh="live" order={32}>
    <Section columns={4}>
      <Stat label="Rolls this week" value={bot.data("dice_overview").week} format="number" />
      <Stat label="Natural 20s this week" value={bot.data("dice_overview").n20} format="number" />
      <Stat label="Natural 1s this week" value={bot.data("dice_overview").n1} format="number" />
      <Stat label="Saved rolls" value={bot.data("dice_overview").saved_count} format="number" unit="of 25" />
    </Section>

    <Tabs>
      <Tab title="Saved rolls">
        <Text tone="muted" when={bot.data("dice_overview").help_line}>{bot.data("dice_overview").help_line}</Text>
        <Form action={bot.method("dice_save")} submit="Save rolls">
          <FieldList name="dice_rolls" label="Rolls" add="Add a roll" max={25} default={bot.data("dice_overview").saved}
            hint="A name is one word, like fireball or sneak-attack. A roll is like 8d6, 2d6+3, 4d6kh3 or adv.">
            <Field name="name" label="Name" type="text" required max={24} />
            <Field name="dice" label="Roll" type="text" required max={40} />
            <Field name="note" label="Note" type="text" max={100} />
          </FieldList>
        </Form>
        <Section title="Try a roll">
          <Text tone="muted">Only you see what comes up. Nothing is posted or kept.</Text>
          <Form action={bot.method("dice_try")} submit="Try the roll">
            <Field name="dice_roll" label="Roll" type="text" required max={200} hint="Like 8d6, 2d6+3, 4d6kh3 or adv" />
          </Form>
        </Section>
      </Tab>

      <Tab title="Recent rolls">
        <List of={bot.data("dice_rolls").rows} paged limit={25} search="Search by name or roll"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everything", value: "all" }, { label: "Natural 20s", value: "n20" },
            { label: "Natural 1s", value: "n1" }, { label: "Coin flips", value: "coin" }] }]}
          empty="No rolls to show. Rolls and coin flips in Discord show up here.">
          {(row) => (
            <Section>
              <Person name={row.name} avatar={row.avatar} time={row.at} />
              <Text>{row.what}</Text>
              <Tag text={row.tag} tone={row.tone} when={row.tag} />
            </Section>
          )}
        </List>
        <Text tone="muted">The bot keeps the last 200 rolls and coin flips.</Text>
        <Button action={bot.method("dice_clear")} label="Clear roll history" tone="danger"
          confirm="This can't be undone." submit="Clear roll history">
          <Text title>Clear roll history?</Text>
          <Text>This removes the rolls kept here and the counts on this page. Saved rolls stay.</Text>
        </Button>
      </Tab>

      <Tab title="This month">
        <Chart of={bot.data("dice_overview").days} kind="bar" stacked x="day" y={["other", "n1", "n20"]}
          names={{ other: "Other rolls", n1: "Natural 1s", n20: "Natural 20s" }} label="Rolls a day this month"
          when={bot.data("dice_overview").days} />
        <Text tone="muted" when={!bot.data("dice_overview").days}>No rolls yet this month.</Text>
        <Table of={bot.data("dice_people").rows} paged limit={25} search="Search by name"
          columns={[
            { key: "name", label: "Player", avatar: "avatar" },
            { key: "rolls", label: "Rolls", format: "number" },
            { key: "n20", label: "Natural 20s", format: "number" },
            { key: "n1", label: "Natural 1s", format: "number" },
            { key: "last", label: "Last roll", format: "relative" },
          ]}
          empty="No one has rolled this month." />
        <Text tone="muted">Players with the most natural 20s come first. Counts start again on the 1st of each month.</Text>
      </Tab>
    </Tabs>
  </Page>
);
