import { Page, Section, Text, Stat, Tabs, Tab, Table, List, Form, Field, Button, Tag, DiscordLink, Window, Message, bot } from "@camel/ui";

export default (
  <Page title="Giveaways" access="member" refresh="off" order={22}>
    <Section columns={4}>
      <Stat label="Running now" value={bot.data("giveaways_board").running_count} format="number" icon="gift" />
      <Stat label="Giveaways you're in" value={bot.data("giveaways_board").mine} format="number" icon="ticket" />
      <Stat label="Prizes to claim" value={bot.data("giveaways_board").to_claim} format="number" icon="hourglass" />
      <Stat label="Prizes won" value={bot.data("giveaways_board").wins} format="number" icon="trophy" />
    </Section>

    <Section tone="warning" when={bot.data("giveaways_board").to_claim}>
      <Text>{bot.data("giveaways_board").claim_line}</Text>
      <Button action={bot.method("giveaways_entry")} label={bot.data("giveaways_board").claim_label}
        args={{ action: "claim", giveaway: bot.data("giveaways_board").claim_giveaway }} />
    </Section>

    <Tabs>
      <Tab title="Running">
        <List of={bot.data("giveaways_board").running} columns={2}
          empty="No giveaways to show. When staff start one in a channel you can see, it shows up here.">
          {(row) => (
            <Section title={row.prize}>
              <Tag text="You're in" tone="success" when={row.in} />
              <Text format="markdown" when={row.about}>{row.about}</Text>
              <Section title="Ends" fact when={row.ends_at}>
                <Text format="relative">{row.ends_at}</Text>
              </Section>
              <Section title="Winners" fact>
                <Text format="number">{row.winners}</Text>
              </Section>
              <Section title="Entered" fact>
                <Text>{row.entered_line}</Text>
              </Section>
              <Section title="Hosted by" fact>
                <Text>{row.host}</Text>
              </Section>
              <Section title="Only for" fact when={row.role_id}>
                <Text format="role">{row.role_id}</Text>
              </Section>
              <Section title="Level to enter" fact when={row.level}>
                <Text format="number">{row.level}</Text>
              </Section>
              <Text size="sm" tone="muted" when={row.chance_line}>{row.chance_line}</Text>
              <Text size="sm" tone="muted" when={row.closed_line}>{row.closed_line}</Text>
              <Text size="sm" tone="muted" when={row.cant_line}>{row.cant_line}</Text>
              <DiscordLink channel={row.channel_id} message={row.message_id} label="Go to the post" />
              <Button action={bot.method("giveaways_entry")} args={{ action: "join", giveaway: row.number }}
                label="Join giveaway" when={row.can_join} />
              <Button action={bot.method("giveaways_entry")} args={{ action: "leave", giveaway: row.number }}
                label="Leave giveaway" when={row.can_leave} />
            </Section>
          )}
        </List>
        <Section title="How entering works" fold>
          <Text>Press Join giveaway on its card, or Join on its post in Discord. When it ends, the bot draws the winners at random. Each entry you have is one more chance.</Text>
          <Text>Someone drawn who has left the server, or no longer meets the rules, is skipped, and someone else is drawn.</Text>
          <Text when={bot.data("giveaways_board").account_line}>{bot.data("giveaways_board").account_line}</Text>
          <Text when={bot.data("giveaways_board").member_line}>{bot.data("giveaways_board").member_line}</Text>
          <Section when={bot.data("giveaways_board").blocked_line}>
            <Text>{bot.data("giveaways_board").blocked_line}</Text>
            <List of={bot.data("giveaways_board").blocked_roles}>
              {(row) => <Text format="role">{row.id}</Text>}
            </List>
          </Section>
          <Section when={bot.data("giveaways_board").bonus_line}>
            <Text>{bot.data("giveaways_board").bonus_line}</Text>
            <List of={bot.data("giveaways_board").bonus_roles}>
              {(row) => <Text format="role">{row.id}</Text>}
            </List>
          </Section>
          <Text when={bot.data("giveaways_board").claim_rule_line}>{bot.data("giveaways_board").claim_rule_line}</Text>
        </Section>
      </Tab>

      <Tab title="Yours" count={bot.data("giveaways_board").to_claim}>
        <List of={bot.data("giveaways_board", { view: "mine" }).rows} paged limit={10}
          empty="You're not in a giveaway yet. Join one in Running, and your prizes show up here too.">
          {(row) => (
            <Section title={row.prize}>
              <Tag text={row.tag} tone={row.tone} />
              <Text>{row.state_line}</Text>
              <Section title="Ends" fact when={row.ends_at}>
                <Text format="relative">{row.ends_at}</Text>
              </Section>
              <Section title="Claim by" fact when={row.claim_by}>
                <Text format="datetime">{row.claim_by}</Text>
              </Section>
              <Section title="Drawn" fact when={row.drawn_at}>
                <Text format="date">{row.drawn_at}</Text>
              </Section>
              <DiscordLink channel={row.channel_id} message={row.message_id} label="Go to the post" />
              <Button action={bot.method("giveaways_entry")} args={{ action: "claim", giveaway: row.number }}
                label={row.claim_label} when={row.can_claim} />
              <Button action={bot.method("giveaways_entry")} args={{ action: "leave", giveaway: row.number }}
                label="Leave giveaway" when={row.can_leave} />
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Results">
        <List of={bot.data("giveaways_board", { view: "ended" }).rows} paged limit={10} opens="results"
          search="Search by prize" empty="No ended giveaways to show. They show up here once their winners are drawn.">
          {(row) => (
            <Section title={row.prize}>
              <Text>{row.won_line}</Text>
              <Text size="sm" tone="muted" format="relative">{row.ended_at}</Text>
              <Text size="sm" tone="muted" when={row.entered_line}>{row.entered_line}</Text>
              <Text size="sm" tone="muted" when={row.your_line}>{row.your_line}</Text>
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Start">
        <Form action={bot.method("giveaways_run")} args={{ action: "start" }} submit="Start giveaway">
          <Field name="prize" label="Prize" type="text" max={200} required hint="What they win." />
          <Field name="about" label="About the prize" type="text" multiline max={1000} hint="Shown under the prize on the post." />
          <Field name="giveaways_runs_for" label="Runs for" type="duration" min={60000} max={5184000000} default={86400000} required
            hint="From 1 minute to 60 days." />
          <Field name="winners" label="Winners" type="number" min={1} max={20} default={1} required />
          <Field name="giveaways_post_channel" label="Post in" type="channel" channelTypes={["text", "announcement"]}
            default={bot.data("giveaways_admin").settings.channel} hint="Where the giveaway is posted." />
          <Field name="giveaways_only_role" label="Only this role can enter" type="role" hint="Leave it empty to let everyone enter." />
          <Message live of={bot.data("giveaways_preview")} />
        </Form>
      </Tab>

      <Tab title="Manage">
        <Section columns={3}>
          <Stat label="Entered so far" value={bot.data("giveaways_admin").entries} format="number" hint="In the giveaways running now." icon="users" />
          <Stat label="Ended this week" value={bot.data("giveaways_admin").ended_week} format="number" icon="calendar" />
          <Stat label="Winners yet to claim" value={bot.data("giveaways_admin").waiting} format="number" icon="hourglass" />
        </Section>
        <Text tone="muted">{bot.data("giveaways_admin").who_line}</Text>
        <Table of={bot.data("giveaways_admin", { view: "list" }).rows} paged limit={10} opens="giveaway"
          search="Search by prize or number"
          filters={[{ name: "show", label: "Show", choices: [
            { label: "Everything", value: "all" }, { label: "Running", value: "running" },
            { label: "Ended", value: "ended" }, { label: "Cancelled", value: "cancelled" }] }]}
          columns={[
            { key: "title", label: "Giveaway" },
            { key: "tag", label: "Status", tag: "tone" },
            { key: "at", label: "Ends or ended", format: "relative" },
            { key: "entries", label: "Entered", format: "number" },
            { key: "channel_id", label: "Channel", format: "channel" },
          ]}
          empty="No giveaways to show. Start one in the Start tab." />
      </Tab>

      <Tab title="Settings">
        <Text tone="muted" when={bot.data("giveaways_admin").owner_line}>{bot.data("giveaways_admin").owner_line}</Text>
        <Form action={bot.method("giveaways_settings")} args={{ was: bot.data("giveaways_admin").settings }} submit="Save settings">
          <Field name="giveaways_channel" label="Giveaway channel" type="channel" channelTypes={["text", "announcement"]}
            default={bot.data("giveaways_admin").settings.channel} hint="Where giveaways go unless one picks its own channel. The bot must be added there." />
          <Field name="giveaways_log_channel" label="Staff log" type="channel" channelTypes={["text"]}
            default={bot.data("giveaways_admin").settings.log_channel} hint="Where the bot notes each start, end, redraw and claim." />
          <Field name="giveaways_account_age" label="Account age to enter" type="duration" min={0} max={31536000000}
            default={bot.data("giveaways_admin").settings.account_age} hint="New Discord accounts can't enter until they're this old. This stops most alts. 0 lets anyone in." />
          <Field name="giveaways_member_age" label="Time in the server to enter" type="duration" min={0} max={31536000000}
            default={bot.data("giveaways_admin").settings.member_age} hint="How long someone must be in the server before they can enter. 0 lets them enter right after they join." />
          <Field name="giveaways_blocked_roles" label="Roles that can't enter" type="role" multiple max={10}
            default={bot.data("giveaways_admin").settings.blocked_roles} hint="Members with any of these can't enter." />
          <Field name="giveaways_bonus_roles" label="Roles with extra entries" type="role" multiple max={10}
            default={bot.data("giveaways_admin").settings.bonus_roles} hint="Members with any of these get extra entries." />
          <Field name="bonus_entries" label="Extra entries for those roles" type="number" min={1} max={10}
            default={bot.data("giveaways_admin").settings.bonus_entries} hint="How many extra entries those roles give." />
          <Field name="giveaways_claim_time" label="Time to claim a prize" type="duration" min={0} max={2592000000}
            default={bot.data("giveaways_admin").settings.claim_time} hint="0 means no claiming. Otherwise winners press Claim in time, or a new winner is drawn." />
          <Field name="message" label="Winner message" type="text" multiline max={300}
            default={bot.data("giveaways_admin").settings.message} hint="{winners} mentions the winners. {prize} is the prize. {host} is the host's name. Leave it empty for the default." />
          <Message live of={bot.data("giveaways_preview", { kind: "win" })} />
        </Form>
      </Tab>
    </Tabs>

    <Window id="results" title="Results">
      {(row) => (
        <Section>
          <Text title>{row.prize}</Text>
          <Text tone="success" when={row.you_won_line}>{row.you_won_line}</Text>
          <Text when={row.you_in_line}>{row.you_in_line}</Text>
          <Text when={row.nobody_line}>{row.nobody_line}</Text>
          <Section title="Won by" fact when={row.winner_names}>
            <Text>{row.winner_names}</Text>
          </Section>
          <Section title="Entered" fact>
            <Text>{row.entered_fact}</Text>
          </Section>
          <Section title="Hosted by" fact>
            <Text>{row.host}</Text>
          </Section>
          <Section title="Drawn" fact>
            <Text format="datetime">{row.drawn_at}</Text>
          </Section>
          <Text size="sm" tone="muted" when={row.claimed_line}>{row.claimed_line}</Text>
          <Text size="sm" tone="muted" when={row.redraw_line}>{row.redraw_line}</Text>
          <Text size="sm" tone="muted" when={row.skipped_line}>{row.skipped_line}</Text>
          <Text size="sm" tone="muted" when={row.ended_line}>{row.ended_line}</Text>
          <Text size="sm" tone="muted" when={row.late_line}>{row.late_line}</Text>
          <Text size="sm" tone="muted" when={row.out_line}>{row.out_line}</Text>
          <DiscordLink channel={row.channel_id} message={row.message_id} label="Go to the post" />
        </Section>
      )}
    </Window>

    <Window id="giveaway" title="Giveaway">
      {(row) => (
        <Section>
          <Text title>{row.title}</Text>
          <Tag text={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).tag} tone={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).tone} />
          <Text format="markdown" when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).about}>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).about}</Text>
          <Section title="Where" fact>
            <DiscordLink channel={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).channel_id} message={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).message_id} label="Go to the post" />
          </Section>
          <Section title="Hosted by" fact>
            <Text>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).host}</Text>
          </Section>
          <Section title="Started" fact>
            <Text format="datetime">{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).starts_at}</Text>
          </Section>
          <Section title="Ends" fact when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).ends_at}>
            <Text format="relative">{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).ends_at}</Text>
          </Section>
          <Section title="Ended" fact when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).ended_at}>
            <Text format="datetime">{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).ended_at}</Text>
          </Section>
          <Section title="Winners" fact>
            <Text format="number">{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).winners}</Text>
          </Section>
          <Section title="Only for" fact when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).role_id}>
            <Text format="role">{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).role_id}</Text>
          </Section>
          <Section title="Level to enter" fact when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).level}>
            <Text format="number">{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).level}</Text>
          </Section>
          <Text>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).entered_line}</Text>
          <Text when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).won_line}>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).won_line}</Text>
          <Text tone="muted" when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).ended_line}>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).ended_line}</Text>
          <Text tone="muted" when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).redraws_line}>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).redraws_line}</Text>
          <Text tone="warning" when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).draw_line}>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).draw_line}</Text>
          <Text tone="muted" when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).cleared_line}>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).cleared_line}</Text>

          <Button action={bot.method("giveaways_run")} args={{ action: "end", giveaway: row.number }} label="End giveaway now"
            when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).can_end_now}
            confirm="Entries close now and the winners are drawn." submit="End giveaway">
            <Text title>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).end_title}</Text>
          </Button>
          <Button action={bot.method("giveaways_run")} args={{ action: "end", giveaway: row.number }} label="Finish the draw"
            when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).can_finish}
            confirm="The bot runs the draw again now, from where it stopped." submit="Finish the draw">
            <Text title>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).finish_title}</Text>
          </Button>
          <Button action={bot.method("giveaways_run")} args={{ action: "reroll", giveaway: row.number }} label="Reroll a winner" tone="danger"
            when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).can_reroll}
            confirm="The winner you pick loses the prize. A new one is drawn at random from the people never drawn." submit="Draw a new winner">
            <Text title>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).reroll_title}</Text>
            <Field name="member" label="Winner to replace" type="select" required
              choices={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).reroll_choices}
              default={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).reroll_default} />
          </Button>
          <Button action={bot.method("giveaways_run")} args={{ action: "reroll", giveaway: row.number, empty: true }} label="Draw for the empty places"
            when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).can_draw_empty}
            confirm="The new winners are announced in the giveaway's channel." submit="Draw winners">
            <Text title>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).empty_title}</Text>
            <Text>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).empty_line}</Text>
          </Button>
          <Button action={bot.method("giveaways_run")} args={{ action: "cancel", giveaway: row.number }} label="Cancel giveaway" tone="danger"
            when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).can_cancel}
            confirm="Nobody wins it, its entries are dropped, and its post says it was cancelled. This can't be undone." submit="Call it off">
            <Text title>Call off this giveaway?</Text>
          </Button>

          <Section title="Who was drawn" when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).has_drawn}>
            <Text size="sm" tone="muted" when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).dm_line}>{bot.data("giveaways_admin", { view: "one", giveaway: row.number }).dm_line}</Text>
            <List of={bot.data("giveaways_admin", { view: "drawn", giveaway: row.number }).rows} paged limit={10}>
              {(row) => (
                <Section>
                  <Text>{row.name}</Text>
                  <Tag text={row.tag} tone={row.tone} />
                  <Section title="Claim by" fact when={row.claim_by}>
                    <Text format="datetime">{row.claim_by}</Text>
                  </Section>
                  <Text size="sm" tone="muted" when={row.reason_line}>{row.reason_line}</Text>
                  <Text size="sm" tone="warning" when={row.warn_line}>{row.warn_line}</Text>
                  <Button action={bot.method("giveaways_run")} args={{ action: "reroll", giveaway: row.number, member: row.user_id, waiting: true }} label="Reroll" tone="danger"
                    when={row.can_reroll} confirm="They lose the prize. A new winner is drawn at random from the people never drawn." submit="Draw someone else">
                    <Text title>{row.reroll_title}</Text>
                    <Text>{row.reroll_line}</Text>
                  </Button>
                </Section>
              )}
            </List>
          </Section>
          <Section title="Entries" when={bot.data("giveaways_admin", { view: "one", giveaway: row.number }).has_entries}>
            <Table of={bot.data("giveaways_admin", { view: "entries", giveaway: row.number }).rows} paged limit={10}
              search="Search by name"
              columns={[
                { key: "name", label: "Member" },
                { key: "tickets", label: "Entries", format: "number" },
                { key: "entered_at", label: "Joined", format: "relative" },
              ]}
              empty="Nobody who entered matches that." />
          </Section>
        </Section>
      )}
    </Window>
  </Page>
);
