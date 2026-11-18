import { Page, Section, Text, Stat, Progress, Tabs, Tab, Table, Form, Field, Button, Switch, Person, Message, Window, bot } from "@camel/ui";

export default (
  <Page title="Leveling" access="member" refresh="off" order={20}>
    <Person name={bot.data("leveling_board", { view: "card" }).name} avatar={bot.data("leveling_board", { view: "card" }).avatar}
      when={bot.data("leveling_board", { view: "card" }).name} />
    <Section columns={3} when={bot.data("leveling_board", { view: "card" }).has_xp}>
      <Stat label="Level" value={bot.data("leveling_board", { view: "card" }).level} format="number" icon="star" />
      <Stat label="Rank" value={bot.data("leveling_board", { view: "card" }).rank_label} hint={bot.data("leveling_board", { view: "card" }).rank_line} icon="trophy" />
      <Stat label="Total XP" value={bot.data("leveling_board", { view: "card" }).xp} format="number" unit="XP" icon="zap" />
    </Section>
    <Progress value={bot.data("leveling_board", { view: "card" }).into} max={bot.data("leveling_board", { view: "card" }).needed}
      label={bot.data("leveling_board", { view: "card" }).progress_label} format="number" unit="XP" when={bot.data("leveling_board", { view: "card" }).has_xp} />
    <Text when={bot.data("leveling_board", { view: "card" }).next_line}>{bot.data("leveling_board", { view: "card" }).next_line}</Text>
    <Text tone="muted" when={bot.data("leveling_board", { view: "card" }).none_line}>{bot.data("leveling_board", { view: "card" }).none_line}</Text>

    <Tabs>
      <Tab title="Leaderboard">
        <Table of={bot.data("leveling_board", { view: "top" }).rows} paged limit={25} search="Search by name" opens="member"
          columns={[
            { key: "place", label: "#", format: "number" },
            { key: "name", label: "Member", avatar: "avatar" },
            { key: "level", label: "Level", format: "number" },
            { key: "xp", label: "XP", format: "number" },
            { key: "into", label: "Next level", progress: "needed", unit: "XP" },
          ]}
          empty="Nobody has XP yet. Chatting in this server earns it." />
        <Text tone="muted" when={bot.data("leveling_board", { view: "card" }).how_line}>{bot.data("leveling_board", { view: "card" }).how_line}</Text>
      </Tab>

      <Tab title="Rewards">
        <Text tone="muted" when={bot.data("leveling_board", { view: "card" }).rewards_line}>{bot.data("leveling_board", { view: "card" }).rewards_line}</Text>
        <Table of={bot.data("leveling_board", { view: "card" }).rewards} empty="No role rewards yet."
          columns={[
            { key: "level", label: "Level", format: "number" },
            { key: "role_id", label: "Role", format: "role" },
            { key: "reached", label: "Reached by", format: "number" },
            { key: "tag", label: "You", tag: "tone" },
          ]}>
          {(row) => (
            <>
              <Button action={bot.method("leveling_reward")} args={{ action: "change", level: row.level }} label="Change role"
                when={bot.data("leveling_admin", { view: "rewards" }).can_edit} confirm="Members who reach this level get the new role. Members past it are updated too, about 20 role changes a minute." submit="Change role">
                <Text title>Change the role for level {row.level}?</Text>
                <Field name="leveling_role" label="New role" type="role" required />
              </Button>
              <Button action={bot.method("leveling_reward")} args={{ action: "remove", level: row.level }} label="Remove reward" tone="danger"
                when={bot.data("leveling_admin", { view: "rewards" }).can_edit} confirm="Members past this level lose its role, about 20 role changes a minute." submit="Remove reward">
                <Text title>Remove the reward for level {row.level}?</Text>
              </Button>
            </>
          )}
        </Table>
        <Text tone="muted" when={bot.data("leveling_admin", { view: "rewards" }).missing_line}>{bot.data("leveling_admin", { view: "rewards" }).missing_line}</Text>
        <Text tone="muted" when={bot.data("leveling_admin", { view: "rewards" }).check_line}>{bot.data("leveling_admin", { view: "rewards" }).check_line}</Text>
        <Text tone="muted" when={bot.data("leveling_admin", { view: "rewards" }).full_line}>{bot.data("leveling_admin", { view: "rewards" }).full_line}</Text>
        <Button action={bot.method("leveling_reward")} args={{ action: "add" }} label="Add a reward"
          when={bot.data("leveling_admin", { view: "rewards" }).can_edit} disabled={bot.data("leveling_admin", { view: "rewards" }).full}
          confirm="Members who reach that level get the role. Members already past it get it too, about 20 role changes a minute." submit="Add reward">
          <Text title>Add a role reward</Text>
          <Text>A level that already has a reward gets this role instead.</Text>
          <Field name="level" label="Level" type="number" min={1} max={1000} required />
          <Field name="leveling_role" label="Role" type="role" required />
        </Button>
        <Form action={bot.method("leveling_settings")} args={{ what: "rewards", was: bot.data("leveling_admin", { view: "rewards" }).was.rewards }} submit="Save">
          <Field name="rewardMode" label="Reward roles kept" type="select" default={bot.data("leveling_admin", { view: "rewards" }).rewardMode}
            choices={[{ label: "Every reward role earned", value: "stack" }, { label: "Only the highest reward role", value: "replace" }]} />
        </Form>
        <Text tone="muted" when={bot.data("leveling_admin", { view: "rewards" }).walk_line}>{bot.data("leveling_admin", { view: "rewards" }).walk_line}</Text>
        <Text tone="muted" when={bot.data("leveling_admin", { view: "rewards" }).recheck_line}>{bot.data("leveling_admin", { view: "rewards" }).recheck_line}</Text>
        <Button action={bot.method("leveling_settings")} args={{ what: "recheck" }} label="Check reward roles"
          when={bot.data("leveling_admin", { view: "rewards" }).can_recheck} />
      </Tab>

      <Tab title="XP">
        <Section columns={3}>
          <Stat label="Members with XP" value={bot.data("leveling_admin", { view: "stats" }).members} format="number" icon="users" />
          <Stat label="Earned XP this week" value={bot.data("leveling_admin", { view: "stats" }).active_week} format="number" icon="activity" />
          <Stat label="Left, XP kept" value={bot.data("leveling_admin", { view: "stats" }).left_kept} format="number" icon="user-minus" />
        </Section>
        <Section title="Change someone's XP">
          <Form action={bot.method("leveling_xp")} submit="Change XP">
            <Field name="leveling_member" label="Member" type="member" required />
            <Field name="change" label="What to do" type="select" default="give"
              choices={[{ label: "Give XP", value: "give" }, { label: "Take XP", value: "take" }, { label: "Set their XP", value: "set" }, { label: "Reset to 0", value: "reset" }]} />
            <Field name="amount" label="How much XP" type="number" min={0} max={10000000} required showIf={{ key: "change", equals: ["give", "take", "set"] }} />
          </Form>
        </Section>
        <Section title="Earning XP">
          <Form action={bot.method("leveling_settings")} args={{ what: "earning", was: bot.data("leveling_admin", { view: "settings" }).was.earning }} submit="Save">
            <Field name="xpMin" label="Least XP a message" type="number" min={1} max={1000} required default={bot.data("leveling_admin", { view: "settings" }).xpMin} />
            <Field name="xpMax" label="Most XP a message" type="number" min={1} max={1000} required default={bot.data("leveling_admin", { view: "settings" }).xpMax} />
            <Field name="leveling_cooldown" label="XP cooldown" type="duration" min={0} max={3600000} required hint="After earning XP, how long until a message earns more."
              default={bot.data("leveling_admin", { view: "settings" }).cooldown} />
            <Field name="leveling_bonusRoles" label="Bonus XP roles" type="role" multiple hint="Members with one of these earn more XP (server boosters, say)."
              default={bot.data("leveling_admin", { view: "settings" }).bonusRoles} />
            <Field name="bonusMultiplier" label="Bonus XP multiplier" type="number" min={1} max={10} required hint="How many times the XP bonus roles earn."
              default={bot.data("leveling_admin", { view: "settings" }).bonusMultiplier} />
            <Field name="leveling_ignoredChannels" label="No-XP channels" type="channel" multiple channelTypes={["text", "announcement"]}
              hint="Messages here earn nothing (a spam or bot channel). Threads in those channels still earn XP." default={bot.data("leveling_admin", { view: "settings" }).ignoredChannels} />
            <Field name="leveling_ignoredRoles" label="No-XP roles" type="role" multiple hint="Members with one of these earn nothing."
              default={bot.data("leveling_admin", { view: "settings" }).ignoredRoles} />
          </Form>
          <Text tone="muted">{bot.data("leveling_admin", { view: "settings" }).channels_line}</Text>
        </Section>
        <Section tone="danger">
          <Text>{bot.data("leveling_admin", { view: "stats" }).reset_line}</Text>
          <Button action={bot.method("leveling_xp")} args={{ action: "everyone" }} label="Reset everyone's XP" tone="danger"
            when={bot.data("leveling_admin", { view: "stats" }).can_reset} submit="Reset everyone"
            confirm="Every member goes back to level 0, and reward roles are taken back about 20 a minute. This can't be undone.">
            <Text title>Reset everyone's XP?</Text>
            <Text>{bot.data("leveling_admin", { view: "stats" }).reset_line}</Text>
          </Button>
        </Section>
      </Tab>

      <Tab title="Level-up messages">
        <Section tone="warning" when={bot.data("leveling_admin", { view: "settings" }).problem_line}>
          <Text>{bot.data("leveling_admin", { view: "settings" }).problem_line}</Text>
          <Text format="channel" when={bot.data("leveling_admin", { view: "settings" }).problem_channel}>{bot.data("leveling_admin", { view: "settings" }).problem_channel}</Text>
        </Section>
        <Switch label="Level-up messages" value={bot.data("leveling_admin", { view: "settings" }).announce} action={bot.method("leveling_settings")}
          args={{ what: "announce" }} name="announce" hint="Say so when someone reaches a new level." />
        <Text tone="muted" when={bot.data("leveling_admin", { view: "settings" }).announce_line}>{bot.data("leveling_admin", { view: "settings" }).announce_line}</Text>
        <Form action={bot.method("leveling_settings")} args={{ what: "messages", was: bot.data("leveling_admin", { view: "settings" }).was.messages }} submit="Save">
          <Field name="announceLevels" label="Which levels get a message" type="select" default={bot.data("leveling_admin", { view: "settings" }).announceLevels}
            choices={[{ label: "Every level", value: "every" }, { label: "Every 5 levels", value: "five" }, { label: "Only levels with a reward role", value: "rewards" }]} />
          <Field name="message" label="Level-up message" type="text" multiline max={300} hint="{user} mentions them, {name} is their name, {level} the new level."
            default={bot.data("leveling_admin", { view: "settings" }).message} />
          <Field name="leveling_channel" label="Level-up channel" type="channel" channelTypes={["text", "announcement"]}
            hint="Where level-up messages go. Empty means where they leveled up. The bot must be added there." default={bot.data("leveling_admin", { view: "settings" }).channel} />
          <Message live of={bot.data("leveling_admin", { view: "preview" }).preview} />
        </Form>
      </Tab>
    </Tabs>

    <Window id="member" title="Member">
      {(row) => (
        <Section>
          <Person name={row.name} avatar={row.avatar} />
          <Section columns={3}>
            <Stat label="Level" value={row.level} format="number" />
            <Stat label="Place" value={row.place_label} />
            <Stat label="Total XP" value={row.xp} format="number" unit="XP" />
          </Section>
          <Progress value={row.into} max={row.needed} label={row.progress_label} format="number" unit="XP" />
          <Text when={row.next_line}>{row.next_line}</Text>
          <Section title="Last earned XP" fact when={bot.data("leveling_admin", { view: "member", member: row.user_id }).last_at}>
            <Text format="relative">{bot.data("leveling_admin", { view: "member", member: row.user_id }).last_at}</Text>
          </Section>
          <Text tone="muted" when={bot.data("leveling_admin", { view: "member", member: row.user_id }).flags_line}>{bot.data("leveling_admin", { view: "member", member: row.user_id }).flags_line}</Text>
          <Button action={bot.method("leveling_xp")} args={{ action: "give", target: row.user_id }} label="Give XP" confirm="It adds to their XP. Reward roles follow their new level." submit="Give XP">
            <Text title>Give {row.name} XP?</Text>
            <Field name="amount" label="How much XP" type="number" min={0} max={10000000} required />
          </Button>
          <Button action={bot.method("leveling_xp")} args={{ action: "take", target: row.user_id }} label="Take XP" confirm="It takes from their XP. Reward roles follow their new level." submit="Take XP">
            <Text title>Take XP from {row.name}?</Text>
            <Field name="amount" label="How much XP" type="number" min={0} max={10000000} required />
          </Button>
          <Button action={bot.method("leveling_xp")} args={{ action: "set", target: row.user_id }} label="Set XP" confirm="Their XP becomes this. Reward roles follow their new level." submit="Set XP">
            <Text title>Set {row.name}'s XP?</Text>
            <Field name="amount" label="Their XP" type="number" min={0} max={10000000} required />
          </Button>
          <Button action={bot.method("leveling_xp")} args={{ action: "reset", target: row.user_id }} label="Reset their XP" tone="danger"
            confirm="They go back to level 0, and their reward roles are taken back." submit="Reset XP">
            <Text title>Reset {row.name}'s XP?</Text>
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
