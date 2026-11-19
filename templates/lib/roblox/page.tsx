import { Page, Section, Text, Stat, Progress, Tabs, Tab, Table, List, Form, Field, Button, Person, Tag, DiscordLink, Window, bot } from "@camel/ui";

export default (
  <Page title="Roblox" access="guildAdmin" refresh="live" order={51}>
    <Section columns={4}>
      <Stat label="Linked members" value={bot.data("roblox_overview").linked} format="number" />
      <Stat label="Held back" value={bot.data("roblox_overview").held} format="number" />
      <Stat label="Rank changes this week" value={bot.data("roblox_overview").ranked_week} format="number" />
      <Stat label="Ranking from Discord" value={bot.data("roblox_overview").ranking.text} hint={bot.data("roblox_overview").ranking.hint} />
    </Section>

    <Section title="Not set up yet" tone="warning" when={bot.data("roblox_overview").setup_line}>
      <Text>{bot.data("roblox_overview").setup_line}</Text>
    </Section>

    <Section title="Needs a fix" tone="warning" when={bot.data("roblox_overview").problems}>
      <Text when={bot.data("roblox_overview").problems.key}>{bot.data("roblox_overview").problems.key}</Text>
      <Text when={bot.data("roblox_overview").problems.roles}>{bot.data("roblox_overview").problems.roles}</Text>
      <Text when={bot.data("roblox_overview").problems.bind}>{bot.data("roblox_overview").problems.bind}</Text>
      <Text when={bot.data("roblox_overview").problems.group}>{bot.data("roblox_overview").problems.group}</Text>
      <Text when={bot.data("roblox_overview").problems.game}>{bot.data("roblox_overview").problems.game}</Text>
      <Text when={bot.data("roblox_overview").problems.nick}>{bot.data("roblox_overview").problems.nick}</Text>
      <Text when={bot.data("roblox_overview").problems.log}>{bot.data("roblox_overview").problems.log}</Text>
      <Text when={bot.data("roblox_overview").problems.rank_log}>{bot.data("roblox_overview").problems.rank_log}</Text>
    </Section>

    <Tabs>
      <Tab title="Members" count={bot.data("roblox_overview").held}>
        <Table of={bot.data("roblox_members").rows} paged limit={25} opens="member" search="Search by Roblox or Discord name"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everyone", value: "all" }, { label: "Held back", value: "held" }, { label: "Let in by staff", value: "allowed" },
            { label: "Not in the group", value: "notin" }, { label: "Unlinked, roles kept", value: "kept" }] }]}
          columns={[
            { key: "name", label: "Member" },
            { key: "status", label: "Status", tag: "tone" },
            { key: "rank", label: "Rank" },
            { key: "roblox_name", label: "Roblox" },
            { key: "checked_at", label: "Last checked", format: "relative" },
          ]}
          empty="Nobody to show. Members show here once they link Roblox with the verify panel." />
      </Tab>

      <Tab title="Roles">
        <Text tone="muted">{bot.data("roblox_binds").about_line}</Text>
        <Section title="Roles the bot can't give" tone="warning" when={bot.data("roblox_binds").problems}>
          <Text when={bot.data("roblox_binds").problems.below}>{bot.data("roblox_binds").problems.below}</Text>
          <Text when={bot.data("roblox_binds").problems.deleted}>{bot.data("roblox_binds").problems.deleted}</Text>
          <Text when={bot.data("roblox_binds").problems.unread}>{bot.data("roblox_binds").problems.unread}</Text>
          <Text when={bot.data("roblox_binds").problems.fixed}>{bot.data("roblox_binds").problems.fixed}</Text>
        </Section>
        <Table of={bot.data("roblox_binds").rows} empty={bot.data("roblox_binds").empty_line}
          columns={[
            { key: "role_id", label: "Role", format: "role" },
            { key: "problem", label: "Problem", tag: "tone" },
            { key: "what", label: "What gives it" },
            { key: "members", label: "Members now", format: "number", align: "end" },
          ]} />
        <Section title="Ranks with no role" when={bot.data("roblox_binds").unbound}>
          <Text tone="muted">Members at these ranks get no rank role.</Text>
          <Table of={bot.data("roblox_binds").unbound}
            columns={[{ key: "rank", label: "Rank" }, { key: "members", label: "Members", format: "number", align: "end" }]} />
          <Text size="sm" tone="muted" when={bot.data("roblox_binds").unbound_more}>{bot.data("roblox_binds").unbound_more}</Text>
        </Section>
        <Section title="Update everyone">
          <Text tone="muted">Checks every linked member now and fixes roles that don't fit. Use it after you change which ranks give which roles.</Text>
          <Progress label="Checked" value={bot.data("roblox_overview").everyone.done} max={bot.data("roblox_overview").everyone.total}
            when={bot.data("roblox_overview").everyone} />
          <Text size="sm" tone="muted" when={bot.data("roblox_overview").everyone_last}>{bot.data("roblox_overview").everyone_last}</Text>
          <Button action={bot.method("roblox_update_everyone")} label="Update everyone" when={bot.data("roblox_overview").can_everyone}
            confirm="Roles that don't fit get fixed. The log channel gets a summary at the end." submit="Update everyone">
            <Text title>Update everyone?</Text>
            <Text>{bot.data("roblox_overview").everyone_line}</Text>
            <Text when={bot.data("roblox_overview").everyone_above}>{bot.data("roblox_overview").everyone_above}</Text>
            <Text when={bot.data("roblox_overview").raid_line}>{bot.data("roblox_overview").raid_line}</Text>
          </Button>
        </Section>
      </Tab>

      <Tab title="Rank log">
        <Text tone="muted">Rows that say By the bot, Made on Roblox or From application weren't made by a staff member.</Text>
        <List of={bot.data("roblox_ranks").rows} paged limit={25} search="Search by name or reason"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everything", value: "all" }, { label: "Promotions", value: "up" }, { label: "Demotions", value: "down" },
            { label: "By staff", value: "staff" }, { label: "From applications", value: "apps" }, { label: "Made on Roblox", value: "roblox" }] }]}
          empty="No rank changes yet. Changes from Discord, from applications and seen on Roblox show here.">
          {(row) => (
            <Section>
              <Person name={row.name} time={row.at} />
              <Tag text={row.tag} tone={row.tone} />
              <Text>{row.change}</Text>
              <Text size="sm" tone="muted" when={row.roblox_name}>{row.roblox_name}</Text>
              <Text size="sm" tone="muted">{row.by}</Text>
              <Text size="sm" tone="muted" when={row.group}>{row.group}</Text>
              <Text quote when={row.reason}>{row.reason}</Text>
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Game">
        <Text tone="muted" when={bot.data("roblox_overview").game.none_line}>{bot.data("roblox_overview").game.none_line}</Text>
        <Section title={bot.data("roblox_overview").game.name} when={bot.data("roblox_overview").game.shown_line}>
          <Section columns={4}>
            <Stat label="Playing" value={bot.data("roblox_overview").game.playing} format="number" />
            <Stat label="Visits" value={bot.data("roblox_overview").game.visits} format="number" />
            <Stat label="Favorites" value={bot.data("roblox_overview").game.favorites} format="number" />
            <Stat label="Today's peak" value={bot.data("roblox_overview").game.peak} format="number" />
          </Section>
          <Text size="sm" tone="muted">{bot.data("roblox_overview").game.shown_line}</Text>
        </Section>
        <DiscordLink channel={bot.data("roblox_overview").game.channel_id} message={bot.data("roblox_overview").game.message_id}
          label="Open the status post" when={bot.data("roblox_overview").game.message_id} />
        <Text tone="muted" when={bot.data("roblox_overview").game.post_line}>{bot.data("roblox_overview").game.post_line}</Text>
        <Button action={bot.method("roblox_settings")} args={{ action: "post_game" }} label="Post the game status"
          when={bot.data("roblox_overview").game.can_post} />
        <Form action={bot.method("roblox_settings")} args={{ action: "game", sent: ["roblox_game", "roblox_gameChannel"] }} submit="Save game">
          <Field name="roblox_game" label="Game" type="text" max={120} default={bot.data("roblox_overview").settings.game}
            hint="Paste your game's link from its Roblox page. Leave it empty for no status post." />
          <Field name="roblox_gameChannel" label="Game status channel" type="channel" channelTypes={["text", "announcement"]}
            default={bot.data("roblox_overview").settings.game_channel} hint="Where the status post lives." />
        </Form>
      </Tab>

      <Tab title="Settings">
        <Text tone="muted">{bot.data("roblox_overview").group_line}</Text>
        <Section when={bot.data("roblox_overview").settings.linked_role_used}>
          <Form action={bot.method("roblox_settings")} args={{ action: "linked", sent: ["roblox_linkedRole"] }} submit="Save">
            <Field name="roblox_linkedRole" label="Role for linked members" type="role" default={bot.data("roblox_overview").settings.linked_role}
              hint="Everyone with a linked Roblox account gets it. Leave it empty for none." />
          </Form>
        </Section>
        <Section title="Who gets roles">
          <Form action={bot.method("roblox_settings")} args={{ action: "roles", sent: ["roblox_minAge"] }} submit="Save">
            <Field name="roblox_minAge" label="Roblox account age, at least" type="duration" min={0} max={31536000000}
              default={bot.data("roblox_overview").settings.min_age} hint="Throwaway accounts are days old. Leave it empty for no limit." />
            <Field name="roblox_mustBeInGroup" label="Must be in our group" type="boolean" default={bot.data("roblox_overview").settings.must_be_in_group}
              hint="Turn it off if recruits join the Discord before the group." />
            <Field name="roblox_oneAccount" label="One Roblox account per member" type="boolean" default={bot.data("roblox_overview").settings.one_account}
              hint="A second member linking the same account is held for staff. It's the surest sign of a second account." />
          </Form>
        </Section>
        <Section title="Keeping roles up to date">
          <Form action={bot.method("roblox_settings")} args={{ action: "checks" }} submit="Save">
            <Field name="roblox_checkEvery" label="Check ranks every" type="duration" min={3600000} max={604800000} required
              default={bot.data("roblox_overview").settings.check_every} hint="Each member's rank is checked at least this often, and when they talk." />
            <Field name="roblox_takeRoles" label="Take roles that no longer fit" type="boolean" default={bot.data("roblox_overview").settings.take_roles}
              hint="Turn it off to only give roles, never take them, such as when moving from another bot or giving roles by hand." />
            <Field name="roblox_onUnlink" label="When someone unlinks" type="select" required default={bot.data("roblox_overview").settings.on_unlink}
              choices={[{ label: "Take their roles", value: "take" }, { label: "Keep their roles for now", value: "keep" }]}
              hint="Kept roles go when staff press Update roles on that member." />
          </Form>
        </Section>
        <Section title="Logs">
          <Form action={bot.method("roblox_settings")} args={{ action: "logs", sent: ["roblox_logChannel", "roblox_rankLog"] }} submit="Save">
            <Field name="roblox_logChannel" label="Log channel" type="channel" channelTypes={["text"]} default={bot.data("roblox_overview").settings.log_channel}
              hint="Links, unlinks, held members and Update everyone." />
            <Field name="roblox_rankLog" label="Rank log channel" type="channel" channelTypes={["text"]} default={bot.data("roblox_overview").settings.rank_log}
              hint="Every rank change." />
            <Field name="roblox_showRobloxChanges" label="Show rank changes made on Roblox" type="boolean"
              default={bot.data("roblox_overview").settings.show_roblox_changes} hint="A line in the rank log when a check sees a new rank." />
          </Form>
        </Section>
        <Section title="Ranking" when={bot.data("roblox_overview").settings.ranking}>
          <Text>{bot.data("roblox_overview").ranking.line}</Text>
          <Text format="markdown" when={bot.data("roblox_overview").ranking.steps_line}>{bot.data("roblox_overview").ranking.steps_line}</Text>
          <Form action={bot.method("roblox_settings")} args={{ action: "ranking", sent: ["roblox_rankRoles"] }} submit="Save">
            <Field name="roblox_rankRoles" label="Can change ranks" type="role" multiple max={25} default={bot.data("roblox_overview").settings.rank_roles}
              hint="Roles that can change ranks besides staff, like trainers or HR. They can only give ranks below their own." />
            <Field name="roblox_rankFromApplications" label="Rank from accepted applications" type="boolean"
              default={bot.data("roblox_overview").settings.rank_from_applications}
              hint="When staff accept an application, the bot gives the Roblox rank that matches its role. Off at first, because it changes your Roblox group." />
          </Form>
        </Section>
      </Tab>
    </Tabs>

    <Window id="member" title="Member">
      {(row) => (
        <Section>
          <Person name={row.name} />
          <Section tone="warning" when={bot.data("roblox_members", { member: row.user_id }).person.role_line}>
            <Text>{bot.data("roblox_members", { member: row.user_id }).person.role_line}</Text>
          </Section>
          <Section tone="warning" when={bot.data("roblox_members", { member: row.user_id }).person.why_line}>
            <Text>{bot.data("roblox_members", { member: row.user_id }).person.why_line}</Text>
          </Section>
          <Section title="Roblox account" fact>
            <Text>{bot.data("roblox_members", { member: row.user_id }).person.account}</Text>
          </Section>
          <Section title="Rank" fact>
            <Text>{bot.data("roblox_members", { member: row.user_id }).person.rank_line}</Text>
          </Section>
          <Section title="Linked" fact when={bot.data("roblox_members", { member: row.user_id }).person.linked_at}>
            <Text format="date">{bot.data("roblox_members", { member: row.user_id }).person.linked_at}</Text>
          </Section>
          <Section title="Last checked" fact when={bot.data("roblox_members", { member: row.user_id }).person.checked_at}>
            <Text format="relative">{bot.data("roblox_members", { member: row.user_id }).person.checked_at}</Text>
          </Section>
          <Section title="Roblox account made" fact when={bot.data("roblox_members", { member: row.user_id }).person.made_at}>
            <Text format="date">{bot.data("roblox_members", { member: row.user_id }).person.made_at}</Text>
          </Section>
          <Text size="sm" tone="muted" when={bot.data("roblox_members", { member: row.user_id }).person.allowed_line}>{bot.data("roblox_members", { member: row.user_id }).person.allowed_line}</Text>
          <Text tone="muted" when={bot.data("roblox_members", { member: row.user_id }).person.missing_line}>{bot.data("roblox_members", { member: row.user_id }).person.missing_line}</Text>
          <Button action={bot.method("roblox_update")} args={{ member: row.user_id }} label="Update roles"
            when={bot.data("roblox_members", { member: row.user_id }).person.can_update} />
          <Button action={bot.method("roblox_let_in")} args={{ member: row.user_id, hold: bot.data("roblox_members", { member: row.user_id }).person.hold,
            roblox: bot.data("roblox_members", { member: row.user_id }).person.roblox }} label="Let in anyway"
            when={bot.data("roblox_members", { member: row.user_id }).person.can_let_in} confirm="The bot gives them their Roblox roles now." submit="Let in anyway">
            <Text title>Let {row.name} in anyway?</Text>
            <Text>{bot.data("roblox_members", { member: row.user_id }).person.let_in_line}</Text>
          </Button>
          <Button action={bot.method("roblox_rank")} args={{ member: row.user_id, roblox: bot.data("roblox_members", { member: row.user_id }).person.roblox,
            from: bot.data("roblox_members", { member: row.user_id }).person.rank_now }} label="Change rank"
            when={bot.data("roblox_members", { member: row.user_id }).person.can_rank} confirm="This changes their rank in the Roblox group." submit="Change rank">
            <Text title>Change {row.name}'s rank?</Text>
            <Text>{bot.data("roblox_members", { member: row.user_id }).person.rank_now_line}</Text>
            <Field name="rank" label="New rank" type="select" required choices={bot.data("roblox_members", { member: row.user_id }).person.rank_choices}
              default={bot.data("roblox_members", { member: row.user_id }).person.rank_default} />
            <Field name="reason" label="Reason" type="text" max={300} hint="Shown in the rank log." />
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
