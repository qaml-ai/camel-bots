import { Page, Section, Text, Stat, Tabs, Tab, List, Table, Chart, Form, Field, FieldList, Button, Person, Tag, bot } from "@camel/ui";

export default (
  <Page title="Dice" access="guildAdmin" refresh="live" order={32}>
    <Section columns={4}>
      <Stat label="Rolls in the last 7 days" value={bot.data("dice_overview").week} format="number" />
      <Stat label="Natural 20s in the last 7 days" value={bot.data("dice_overview").n20} format="number" />
      <Stat label="Natural 1s in the last 7 days" value={bot.data("dice_overview").n1} format="number" />
      <Stat label="Saved rolls" value={bot.data("dice_overview").saved_count} format="number" unit="of 25" />
    </Section>
    <Text tone="muted" when={bot.data("dice_overview").n20_line}>{bot.data("dice_overview").n20_line}</Text>

    <Tabs>
      <Tab title="Saved rolls">
        <Text tone="muted" when={bot.data("dice_overview").help_line}>{bot.data("dice_overview").help_line}</Text>
        <Table of={bot.data("dice_overview").saved_rows}
          columns={[{ key: "name", label: "Name" }, { key: "dice", label: "Roll" }, { key: "note", label: "Note" }]}
          empty="No saved rolls yet. Add the server's usual rolls just below, like fireball for 8d6." />
        <Section title="Add or change saved rolls" fold>
          <Form action={bot.method("dice_save")} args={{ version: bot.data("dice_overview").saved_version }} submit="Save rolls">
            <FieldList name="dice_rolls" label="Rolls" add="Add a roll" max={25} default={bot.data("dice_overview").saved}
              hint="A name is one word, like fireball or sneak-attack. A roll is like 8d6, 2d6+3, 4d6kh3 (keep the best 3) or adv (the better of two d20s).">
              <Field name="name" label="Name" type="text" required max={24} />
              <Field name="dice" label="Roll" type="text" required max={40} />
              <Field name="note" label="Note" type="text" max={100} hint="Players see it beside the roll when they list saved rolls in Discord." />
            </FieldList>
          </Form>
        </Section>
        <Section title="Try a roll">
          <Text tone="muted">Only you see what comes up. Nothing is posted or kept.</Text>
          <Form action={bot.method("dice_try")} submit="Try the roll">
            <Field name="dice_roll" label="Roll" type="text" required max={200} hint="Like 8d6, 2d6+3, or a saved roll like fireball" />
          </Form>
        </Section>
      </Tab>

      <Tab title="Recent rolls">
        <List of={bot.data("dice_rolls").rows} paged limit={25} search="Search by name or roll"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everything", value: "all" }, { label: "Natural 20s", value: "n20" },
            { label: "Natural 1s", value: "n1" }, { label: "Coin flips", value: "coin" }] }]}
          empty="No rolls yet. Rolls and coin flips from Discord show up here.">
          {(row) => (
            <Section>
              <Person name={row.name} avatar={row.avatar} time={row.at} />
              <Text format="markdown">{row.what}</Text>
              <Tag text={row.tag} tone={row.tone} when={row.tag} />
            </Section>
          )}
        </List>
        <Text tone="muted">The bot keeps the last 200 rolls and coin flips, from every channel.</Text>
        <Button action={bot.method("dice_clear")} label="Clear roll history" tone="danger" when={bot.data("dice_overview").history}
          confirm="This deletes the rolls listed here, the counts for the last 7 days, and this month's chart and players, for good."
          submit="Clear roll history">
          <Text title>Clear roll history?</Text>
          <Text>Saved rolls stay.</Text>
        </Button>
      </Tab>

      <Tab title="This month">
        <Chart of={bot.data("dice_overview").days} kind="bar" stacked x="day" y={["other", "n1", "n20"]}
          names={{ other: "Other rolls", n1: "Natural 1s", n20: "Natural 20s" }} label="Rolls a day this month" />
        <Section title="Players this month" description="Most natural 20s first. Counts start again on the 1st.">
          <Table of={bot.data("dice_people").rows} paged limit={25} search="Search by name"
            columns={[
              { key: "name", label: "Player", avatar: "avatar" },
              { key: "rolls", label: "Rolls", format: "number" },
              { key: "n20", label: "Natural 20s", format: "number" },
              { key: "n1", label: "Natural 1s", format: "number" },
              { key: "last", label: "Last roll", format: "relative" },
            ]}
            empty="No one has rolled dice this month. Anyone who rolls shows up here." />
        </Section>
      </Tab>
    </Tabs>
  </Page>
);
