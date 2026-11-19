import { Page, Section, Text, Stat, Progress, Tabs, Tab, Table, List, Chart, Form, Field, Button, Switch, Person, Tag, DiscordLink, Window, bot } from "@camel/ui";

export default (
  <Page title="Economy" access="member" refresh="off" order={21}>
    <Section columns={4}>
      <Stat label="Your coins" value={bot.data("economy_me").balance_line} />
      <Stat label="Your place" value={bot.data("economy_me").place_line} hint="On the richest board" />
      <Stat label="Daily streak" value={bot.data("economy_me").streak_line} />
      <Stat label="Earned in all" value={bot.data("economy_me").earned_line} />
    </Section>
    <Section tone="warning" when={bot.data("economy_me").frozen_line}>
      <Text>{bot.data("economy_me").frozen_line}</Text>
    </Section>
    <Text tone="success" when={bot.data("economy_me").boost_line}>{bot.data("economy_me").boost_line}</Text>

    <Tabs>
      <Tab title="Wallet">
        <Section title="Earn more">
          <Text>{bot.data("economy_me").daily_line}</Text>
          <Text>{bot.data("economy_me").work_line}</Text>
          <Text tone="muted">{bot.data("economy_me").chat_line}</Text>
        </Section>
        <Section title="Your items">
          <List of={bot.data("economy_me").items} columns={2} empty="You have no items yet. See what's on the Shop tab.">
            {(row) => (
              <Section>
                <Text>{row.name}</Text>
                <Tag text={row.qty_line} when={row.qty_line} />
                <Text size="sm" tone="muted" when={row.about_line}>{row.about_line}</Text>
                <Text format="markdown" when={row.reply_line}>{row.reply_line}</Text>
                <Button action={bot.method("economy_item")} args={{ item: row.item_id, what: "use" }} label={row.use_label} when={row.can_use}
                  confirm="It's used up, and staff get a message." submit="Use it">
                  <Text title>Use {row.name}?</Text>
                  <Text>{row.use_line}</Text>
                </Button>
              </Section>
            )}
          </List>
          <Text size="sm" tone="muted" when={bot.data("economy_me").request_line}>{bot.data("economy_me").request_line}</Text>
        </Section>
        <Section title="Roles from the shop" when={bot.data("economy_me").has_roles}>
          <List of={bot.data("economy_me").roles}>
            {(row) => (
              <Section>
                <Text format="role">{row.role_id}</Text>
                <Text size="sm" tone="muted">{row.until_line}</Text>
                <Text format="markdown" when={row.reply_line}>{row.reply_line}</Text>
              </Section>
            )}
          </List>
        </Section>
        <Section title="Last 7 days">
          <List of={bot.data("economy_me").days} empty="Nothing earned in the last 7 days yet. Your daily is a good start.">
            {(row) => (
              <Section>
                <Text>{row.label}</Text>
                <Tag text={row.total_line} tone={row.tone} />
                <Text size="sm" tone="muted">{row.line}</Text>
              </Section>
            )}
          </List>
        </Section>
        <Section title="History" description="Gifts, buys, prizes and staff changes. Daily pay, shifts, chat and games are in Last 7 days.">
          <List of={bot.data("economy_lists", { view: "history" }).rows} paged limit={10}
            empty="Nothing here yet.">
            {(row) => (
              <Section>
                <Text>{row.line}</Text>
                <Tag text={row.delta_line} tone={row.tone} when={row.delta_line} />
                <Text size="sm" tone="muted" format="relative">{row.at}</Text>
              </Section>
            )}
          </List>
          <Text size="sm" tone="muted">Changes are kept for 180 days.</Text>
        </Section>
        <Section title="How the casino pays" fold when={bot.data("economy_me").casino}>
          <Text>{bot.data("economy_me").casino.flip_line}</Text>
          <Text>{bot.data("economy_me").casino.slots_line}</Text>
          <Text>{bot.data("economy_me").casino.here_line}</Text>
          <Text tone="muted">{bot.data("economy_me").casino.where_line}</Text>
          <Text size="sm" tone="muted">Coins are for fun. They can't be bought with money or cashed out.</Text>
        </Section>
      </Tab>

      <Tab title="Shop">
        <List of={bot.data("economy_lists", { view: "shop" }).rows} paged limit={24} columns={2} empty="The shop is empty for now.">
          {(row) => (
            <Section>
              <Text>{row.name}</Text>
              <Text size="sm" tone="muted" when={row.about_line}>{row.about_line}</Text>
              <Text size="sm" tone="success" when={row.have_line}>{row.have_line}</Text>
              <Text size="sm" tone="warning" when={row.why_line}>{row.why_line}</Text>
              <Text size="sm" format="role" when={row.needs_role}>{row.needs_role}</Text>
              <Progress value={row.saved} max={row.price} label="Saved" hint={row.saved_line} format="number" when={row.saved_line} />
              <Button action={bot.method("economy_item")} args={{ item: row.item_id, what: "buy", price: row.price }} label={row.buy_label} disabled={row.cannot}
                confirm="It's paid from your balance now." submit="Buy">
                <Text title>Buy {row.name}?</Text>
                <Text>{row.buy_line}</Text>
              </Button>
            </Section>
          )}
        </List>
        <Section title="Manage the shop">
          <Text when={bot.data("economy_overview").start_line}>{bot.data("economy_overview").start_line}</Text>
          <Text size="sm" tone="muted">{bot.data("economy_overview").items_help}</Text>
          <Table of={bot.data("economy_records", { view: "items" }).rows} paged limit={10} opens="item"
            columns={[
              { key: "name", label: "Item" },
              { key: "price_line", label: "Price", align: "end" },
              { key: "gives_line", label: "What it is" },
              { key: "stock_line", label: "Stock" },
              { key: "sold", label: "Sold", format: "number", align: "end" },
            ]}
            empty="No items yet. Add one below.">
            {(row) => <Switch label="In the shop" value={row.in_shop} action={bot.method("economy_shop")} args={{ item: row.item_id, what: "show" }} />}
          </Table>
          <Section title="Add an item" fold>
            <Form action={bot.method("economy_shop")} args={{ item: 0, what: "save" }} submit="Add item">
              <Field name="kind" label="What it gives" type="select" default="collectible"
                choices={[{ label: "A collectible", value: "collectible" }, { label: "A role", value: "role" }, { label: "A request to staff", value: "request" }]}
                hint="A collectible stays in their items. A role is given when bought. A request is used later to ask staff for something." />
              <Field name="economy_role" label="Role it gives" type="role" required showIf={{ key: "kind", equals: "role" }} />
              <Field name="length" label="How long the role lasts" type="select" default="none" showIf={{ key: "kind", equals: "role" }}
                choices={[{ label: "For good", value: "none" }, { label: "1 hour", value: "3600000" }, { label: "1 day", value: "86400000" },
                  { label: "3 days", value: "259200000" }, { label: "1 week", value: "604800000" }, { label: "2 weeks", value: "1209600000" },
                  { label: "30 days", value: "2592000000" }, { label: "90 days", value: "7776000000" }, { label: "A year", value: "31536000000" }]}
                hint="Buying it again adds this much more." />
              <Field name="name" label="Name" type="text" max={60} required />
              <Field name="price" label="Price" type="number" min={1} max={1000000000} required />
              <Field name="description" label="Description" type="text" multiline max={200} />
              <Field name="reply" label="Message after buying or using" type="text" multiline max={300} hint="Only the member who buys it sees this." />
              <Field name="limit" label="Each member can buy" type="number" min={0} max={1000000} default={0} hint="0 means no limit." />
              <Field name="stock" label="Stock" type="number" min={0} max={1000000} hint="How many there are. Leave empty for no limit." />
              <Field name="economy_only_for" label="Only members with this role can buy" type="role" hint="Leave empty for anyone." />
            </Form>
          </Section>
        </Section>
      </Tab>

      <Tab title="Leaderboard">
        <Table of={bot.data("economy_lists", { view: "board" }).rows} paged limit={10}
          filters={[{ name: "board", label: "Board", choices: [
            { label: "Richest", value: "rich" }, { label: "Top earners this week", value: "week" }] }]}
          columns={[
            { key: "place", label: "#", format: "number" },
            { key: "name", label: "Member", avatar: "user_id" },
            { key: "amount_line", label: "Coins", align: "end" },
          ]}
          empty="Nobody is on this board yet." />
        <Text size="sm" tone="muted">Top earners this week counts daily, role pay, work, chat and prizes from the last 7 days, not the casino or gifts. Frozen coins are left off both boards.</Text>
      </Tab>

      <Tab title="Members">
        <Section title="Across the server" columns={4}>
          <Stat label="Held by members" value={bot.data("economy_overview").held_line} />
          <Stat label="Members with coins" value={bot.data("economy_overview").members} format="number" hint="Frozen coins included" />
          <Stat label="Earned this week" value={bot.data("economy_overview").earned_line} />
          <Stat label="Spent in the shop this week" value={bot.data("economy_overview").spent_line} />
        </Section>
        <Text tone="muted">{bot.data("economy_overview").casino_line}</Text>
        <Section title="Coins in and out, last 14 days" fold>
          <Chart of={bot.data("economy_overview").days} kind="bar" x="day" y={["earned", "spent", "lost"]}
            names={{ earned: "Earned", spent: "Spent in the shop", lost: "Lost at the casino" }} />
        </Section>
        <Table of={bot.data("economy_records", { view: "members" }).rows} paged limit={10} opens="member" search="Search by name or ID"
          filters={[{ name: "show", label: "Show", choices: [{ label: "Everyone", value: "all" }, { label: "Frozen coins", value: "frozen" }] }]}
          columns={[
            { key: "name_line", label: "Member", avatar: "user_id" },
            { key: "balance_line", label: "Coins", align: "end" },
            { key: "earned_line", label: "Earned in all", align: "end" },
            { key: "streak", label: "Daily streak", format: "number", align: "end" },
            { key: "last_at", label: "Last active", format: "relative" },
          ]}
          empty="No one here has coins yet." />
      </Tab>

      <Tab title="Requests" count={bot.data("economy_overview").open_requests}>
        <Section title="Requests from the shop" description="Do what each one asks, then press Mark done. Need details? Ask the member in Discord.">
          <List of={bot.data("economy_records", { view: "requests" }).rows} paged limit={10}
            filters={[{ name: "status", label: "Show", choices: [{ label: "Open", value: "open" }, { label: "Done", value: "done" }] }]}
            empty="No requests here. When a member uses a request item, it shows up here and in the request or log channel.">
            {(row) => (
              <Section>
                <Person name={row.name} avatar={row.user_id} time={row.at} />
                <Text>{row.item_line}</Text>
                <Text size="sm" tone="muted" when={row.about_line}>{row.about_line}</Text>
                <Text size="sm" tone="muted" when={row.done_line}>{row.done_line}</Text>
                <DiscordLink channel={row.channel_id} message={row.message_id} label="Open the post" when={row.message_id} />
                <DiscordLink channel={row.ticket_id} label="Open the ticket" when={row.ticket_id} />
                <Button action={bot.method("economy_staff")} args={{ what: "done", request: row.request_id }} label="Mark done" when={row.can_done} />
              </Section>
            )}
          </List>
        </Section>
      </Tab>

      <Tab title="Earning">
        <Section title="Coin boost">
          <Text when={bot.data("economy_overview").boost_line}>{bot.data("economy_overview").boost_line}</Text>
          <Form action={bot.method("economy_staff")} args={{ what: "boost" }} submit="Start boost">
            <Field name="times" label="Multiplier" type="select" required
              choices={[{ label: "1.5×", value: 1.5 }, { label: "2×", value: 2 }, { label: "3×", value: 3 }, { label: "4×", value: 4 }, { label: "5×", value: 5 }, { label: "10×", value: 10 }]} />
            <Field name="length" label="For how long" type="select" required
              choices={[{ label: "1 hour", value: 3600000 }, { label: "6 hours", value: 21600000 }, { label: "12 hours", value: 43200000 }, { label: "1 day", value: 86400000 },
                { label: "2 days", value: 172800000 }, { label: "3 days", value: 259200000 }, { label: "1 week", value: 604800000 }, { label: "2 weeks", value: 1209600000 }]} />
          </Form>
          <Button action={bot.method("economy_staff")} args={{ what: "end_boost" }} label="End the boost" tone="danger" when={bot.data("economy_overview").boost_on}
            confirm="Daily, work, chat and role pay go back to normal.">
            <Text title>End the coin boost?</Text>
          </Button>
        </Section>
        <Section title="Daily">
          <Form action={bot.method("economy_settings")} args={{ was: bot.data("economy_overview").settings }} submit="Save">
            <Field name="dailyAmount" label="Daily coins" type="number" min={0} max={1000000} required default={bot.data("economy_overview").settings.dailyAmount} hint="The daily's base pay." />
            <Field name="streakBonus" label="Streak bonus" type="number" min={0} max={100000} required default={bot.data("economy_overview").settings.streakBonus} hint="Extra for each day in a row." />
            <Field name="streakMax" label="Streak bonus days" type="number" min={0} max={365} required default={bot.data("economy_overview").settings.streakMax} hint="Days the bonus keeps growing." />
          </Form>
        </Section>
        <Section title="Work">
          <Form action={bot.method("economy_settings")} args={{ was: bot.data("economy_overview").settings }} submit="Save">
            <Field name="workMin" label="Least work pay" type="number" min={0} max={1000000} required default={bot.data("economy_overview").settings.workMin} hint="Odd jobs' pay." />
            <Field name="workMax" label="Most work pay" type="number" min={0} max={1000000} required default={bot.data("economy_overview").settings.workMax} />
            <Field name="economy_workCooldown" label="Time between shifts" type="duration" min={60000} max={86400000} required default={bot.data("economy_overview").settings.economy_workCooldown} />
          </Form>
        </Section>
        <Section title="Jobs" description={bot.data("economy_overview").work_line}>
          <Table of={bot.data("economy_overview").jobs} opens="job"
            columns={[{ key: "name", label: "Job" }, { key: "role_id", label: "Needs role", format: "role" }, { key: "pay_line", label: "Pay a shift" }]}
            empty="No jobs yet, so everyone works Odd jobs." />
        </Section>
        <Section title="Add a job" fold when={bot.data("economy_overview").can_add_job}>
          <Form action={bot.method("economy_staff")} args={{ what: "job", job: 0 }} submit="Add job">
            <Field name="name" label="Name" type="text" max={40} required hint="Like Police officer." />
            <Field name="economy_role" label="Needs this role" type="role" hint="Leave empty so anyone can work it." />
            <Field name="low" label="Least pay" type="number" min={0} max={1000000} required />
            <Field name="high" label="Most pay" type="number" min={0} max={1000000} required />
            <Field name="lines" label="What they do" type="text" multiline max={1000} hint="One line each. Write {coins} where the pay goes. Leave empty and the bot writes them." />
          </Form>
        </Section>
        <Section title="Chat">
          <Switch label="Coins for chatting" value={bot.data("economy_overview").settings.chatCoins} action={bot.method("economy_settings")} name="chatCoins" args={{ was: bot.data("economy_overview").settings }} />
          <Form action={bot.method("economy_settings")} args={{ was: bot.data("economy_overview").settings }} submit="Save">
            <Field name="chatMin" label="Least chat coins" type="number" min={0} max={1000} required default={bot.data("economy_overview").settings.chatMin} hint="Coins a message." />
            <Field name="chatMax" label="Most chat coins" type="number" min={0} max={1000} required default={bot.data("economy_overview").settings.chatMax} hint="Coins a message." />
            <Field name="economy_chatCooldown" label="Time between chat coins" type="duration" min={10000} max={3600000} required default={bot.data("economy_overview").settings.economy_chatCooldown} hint="A message earns at most once in this time." />
            <Field name="chatDailyCap" label="Chat coins a day" type="number" min={0} max={1000000} required default={bot.data("economy_overview").settings.chatDailyCap} hint="Most a member earns from chat a day. 0 means no cap. Stops spam from farming coins." />
            <Field name="economy_noCoinChannels" label="No-coin channels" type="channel" multiple default={bot.data("economy_overview").settings.economy_noCoinChannels} hint="Messages here earn nothing (spam, bot and counting channels)." />
          </Form>
        </Section>
        <Section title="Role pay">
          <Table of={bot.data("economy_overview").pay}
            columns={[{ key: "role_id", label: "Role", format: "role" }, { key: "amount_line", label: "Extra with each daily" }]}
            empty="No role pay yet. Members with a role can get more coins with each daily.">
            {(row) => (
              <Button action={bot.method("economy_staff")} args={{ what: "unpay", pay: row.role_id }} label="Remove" submit="Remove role pay"
                confirm="Members with this role stop getting its extra coins with each daily.">
                <Text title>Remove this role pay?</Text>
                <Text format="role">{row.role_id}</Text>
              </Button>
            )}
          </Table>
          <Form action={bot.method("economy_staff")} args={{ what: "pay" }} submit="Add role pay">
            <Field name="economy_role" label="Role" type="role" required />
            <Field name="coins" label="Extra with each daily" type="select" required
              choices={[{ label: "10", value: 10 }, { label: "25", value: 25 }, { label: "50", value: 50 }, { label: "100", value: 100 }, { label: "250", value: 250 },
                { label: "500", value: 500 }, { label: "1,000", value: 1000 }, { label: "2,500", value: 2500 }, { label: "5,000", value: 5000 }]}
              hint="Pay from several roles adds up." />
          </Form>
        </Section>
        <Section title="Normal rate">
          <Form action={bot.method("economy_settings")} args={{ was: bot.data("economy_overview").settings }} submit="Save">
            <Field name="multiplier" label="Everyone earns this many times" type="number" min={0.1} max={10} required default={bot.data("economy_overview").settings.multiplier}
              hint="1 is normal pay, 2 is double. It counts for daily, streak, role pay, work and chat. A boost replaces it while on." />
          </Form>
        </Section>
      </Tab>

      <Tab title="Settings">
        <Section title="Money">
          <Form action={bot.method("economy_settings")} args={{ was: bot.data("economy_overview").settings }} submit="Save">
            <Field name="currencyName" label="Money's name" type="text" max={24} required default={bot.data("economy_overview").settings.currencyName} hint="What the money is called, like coins or tacos." />
            <Field name="currencyEmoji" label="Money's emoji" type="emoji" required default={bot.data("economy_overview").settings.currencyEmoji} hint="Shown before every amount in Discord." />
          </Form>
        </Section>
        <Section title="Casino">
          <Switch label="Coin flip and slots" value={bot.data("economy_overview").settings.casino} action={bot.method("economy_settings")} name="casino" args={{ was: bot.data("economy_overview").settings }}
            hint="Turn off for a younger server, or one that doesn't want them." />
          <Form action={bot.method("economy_settings")} args={{ was: bot.data("economy_overview").settings }} submit="Save">
            <Field name="economy_casinoChannels" label="Casino channels" type="channel" multiple default={bot.data("economy_overview").settings.economy_casinoChannels} hint="Where games can be played. Leave empty to allow every channel." />
            <Field name="maxBet" label="Biggest bet" type="number" min={10} max={1000000000} required default={bot.data("economy_overview").settings.maxBet} hint="Most one game can bet. The least is 10." />
          </Form>
        </Section>
        <Section title="Sending coins">
          <Form action={bot.method("economy_settings")} args={{ was: bot.data("economy_overview").settings }} submit="Save">
            <Field name="economy_minAccountAge" label="Account age to send" type="duration" min={0} max={7776000000} required default={bot.data("economy_overview").settings.economy_minAccountAge} hint="Discord accounts newer than this can't send coins." />
            <Field name="economy_newMemberWait" label="Wait to send" type="duration" min={0} max={2592000000} required default={bot.data("economy_overview").settings.economy_newMemberWait} hint="Members who joined more recently can't send coins." />
            <Field name="receiveLimit" label="Most received a day" type="number" min={0} max={1000000000} required default={bot.data("economy_overview").settings.receiveLimit}
              hint="Most one member can get from other members in a day. Stops alts feeding one main. Staff gifts and prizes don't count. 0 means no limit." />
          </Form>
        </Section>
        <Section title="Channels">
          <Form action={bot.method("economy_settings")} args={{ form: "channels", was: bot.data("economy_overview").settings }} submit="Save">
            <Field name="economy_logChannel" label="Log channel" type="channel" channelTypes={["text"]} default={bot.data("economy_overview").settings.economy_logChannel} hint="Where staff changes, big sends, purchases and resets go. Leave empty to turn it off." />
            <Field name="economy_requestChannel" label="Request channel" type="channel" channelTypes={["text"]} default={bot.data("economy_overview").settings.economy_requestChannel} hint="Where request items reach staff. Leave empty to use the log channel." />
          </Form>
        </Section>
        <Section title="Staff">
          <Switch label="Staff can change their own coins" value={bot.data("economy_overview").settings.staffSelfEdit} action={bot.method("economy_settings")} name="staffSelfEdit" args={{ was: bot.data("economy_overview").settings }}
            hint="Here and in Discord. The server owner always can." />
        </Section>
        <Text tone="muted">{bot.data("economy_overview").discord_line}</Text>
      </Tab>
    </Tabs>

    <Window id="member" title="Member">
      {(row) => (
        <Section when={bot.data("economy_overview", { view: "member", member: row.user_id }).name}>
          <Person name={row.name} avatar={row.user_id} />
          <Section title="Coins" fact>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).balance_line}</Text>
          </Section>
          <Section title="Earned in all" fact>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).earned_line}</Text>
          </Section>
          <Section title="Spent in the shop" fact>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).spent_line}</Text>
          </Section>
          <Section title="Daily streak" fact>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).streak_line}</Text>
          </Section>
          <Section title="Place" fact>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).place_line}</Text>
          </Section>
          <Section title="User ID" fact>
            <Text>{row.user_id}</Text>
          </Section>
          <Section columns={1}>
            <Section title="Items" fact when={bot.data("economy_overview", { view: "member", member: row.user_id }).items_list}>
              <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).items_list}</Text>
            </Section>
            <Section title="Roles from the shop" fact when={bot.data("economy_overview", { view: "member", member: row.user_id }).roles_list}>
              <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).roles_list}</Text>
            </Section>
          </Section>
          <Text tone="warning" when={bot.data("economy_overview", { view: "member", member: row.user_id }).frozen_line}>{bot.data("economy_overview", { view: "member", member: row.user_id }).frozen_line}</Text>
          <Text tone="muted" when={bot.data("economy_overview", { view: "member", member: row.user_id }).cant_line}>{bot.data("economy_overview", { view: "member", member: row.user_id }).cant_line}</Text>
          <Button action={bot.method("economy_change")} args={{ member: row.user_id, what: "give" }} label="Give coins"
            when={bot.data("economy_overview", { view: "member", member: row.user_id }).can_change} confirm="They get the coins now.">
            <Text title>Give coins to {row.name}?</Text>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).give_line}</Text>
            <Field name="amount" label="How many" type="number" min={1} max={1000000000} required />
            <Field name="reason" label="Why, for the log" type="text" max={200} />
          </Button>
          <Button action={bot.method("economy_change")} args={{ member: row.user_id, what: "take" }} label="Take coins"
            when={bot.data("economy_overview", { view: "member", member: row.user_id }).can_change} confirm="The coins go now.">
            <Text title>Take coins from {row.name}?</Text>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).take_line}</Text>
            <Field name="amount" label="How many" type="number" min={1} max={1000000000} required />
            <Field name="reason" label="Why, for the log" type="text" max={200} />
          </Button>
          <Button action={bot.method("economy_change")} args={{ member: row.user_id, what: "set" }} label="Set coins"
            when={bot.data("economy_overview", { view: "member", member: row.user_id }).can_change} confirm="Their coins become this amount now.">
            <Text title>Set {row.name}'s coins?</Text>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).set_line}</Text>
            <Field name="amount" label="New amount" type="number" min={0} max={1000000000} required />
            <Field name="reason" label="Why, for the log" type="text" max={200} />
          </Button>
          <Button action={bot.method("economy_change")} args={{ member: row.user_id, what: "undo", undo: bot.data("economy_overview", { view: "member", member: row.user_id }).undo_id }} label="Undo last change"
            when={bot.data("economy_overview", { view: "member", member: row.user_id }).undo_id} confirm="That change is taken back.">
            <Text title>Undo your last change?</Text>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).undo_line}</Text>
          </Button>
          <Button action={bot.method("economy_change")} args={{ member: row.user_id, what: "freeze" }} label="Freeze coins"
            when={bot.data("economy_overview", { view: "member", member: row.user_id }).can_change} confirm="Their coins stay.">
            <Text title>Freeze {row.name}'s coins?</Text>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).freeze_line}</Text>
            <Field name="reason" label="Why, for the log" type="text" max={200} />
          </Button>
          <Button action={bot.method("economy_change")} args={{ member: row.user_id, what: "unfreeze" }} label="Unfreeze coins"
            when={bot.data("economy_overview", { view: "member", member: row.user_id }).frozen} confirm="They can send, bet and buy again.">
            <Text title>Unfreeze {row.name}'s coins?</Text>
            <Field name="reason" label="Why, for the log" type="text" max={200} />
          </Button>
          <Button action={bot.method("economy_change")} args={{ member: row.user_id, what: "reset" }} label="Reset their coins" tone="danger"
            when={bot.data("economy_overview", { view: "member", member: row.user_id }).can_change} confirm="This can't be undone.">
            <Text title>Reset {row.name}'s coins?</Text>
            <Text>{bot.data("economy_overview", { view: "member", member: row.user_id }).reset_line}</Text>
            <Field name="reason" label="Why, for the log" type="text" max={200} />
          </Button>
          <Section title="History">
            <List of={bot.data("economy_records", { view: "history", member: row.user_id }).rows} paged limit={10} empty="Nothing in their history yet.">
              {(row) => (
                <Section>
                  <Text>{row.line}</Text>
                  <Tag text={row.delta_line} tone={row.tone} when={row.delta_line} />
                  <Text size="sm" tone="muted" format="relative">{row.at}</Text>
                </Section>
              )}
            </List>
          </Section>
        </Section>
      )}
    </Window>

    <Window id="item" title="Shop item">
      {(row) => (
        <Section when={bot.data("economy_records", { view: "item", item: row.item_id }).name}>
          <Text title>{row.name}</Text>
          <Text size="sm">{row.price_line}</Text>
          <Section tone="warning" when={bot.data("economy_records", { view: "item", item: row.item_id }).role_line}>
            <Text>{bot.data("economy_records", { view: "item", item: row.item_id }).role_line}</Text>
          </Section>
          <Switch label="In the shop" value={bot.data("economy_records", { view: "item", item: row.item_id }).in_shop} action={bot.method("economy_shop")} args={{ item: row.item_id, what: "show" }}
            hint="Hidden items can't be bought. Members keep what they bought." />
          <Form action={bot.method("economy_shop")} args={{ item: row.item_id, what: "save", stock_was: bot.data("economy_records", { view: "item", item: row.item_id }).stock }} submit="Save">
            <Field name="kind" label="What it gives" type="select" default={bot.data("economy_records", { view: "item", item: row.item_id }).kind}
              choices={[{ label: "A collectible", value: "collectible" }, { label: "A role", value: "role" }, { label: "A request to staff", value: "request" }]}
              hint="A collectible stays in their items. A role is given when bought. A request is used later to ask staff for something." />
            <Field name="economy_role" label="Role it gives" type="role" required showIf={{ key: "kind", equals: "role" }} default={bot.data("economy_records", { view: "item", item: row.item_id }).economy_role} />
            <Field name="length" label="How long the role lasts" type="select" showIf={{ key: "kind", equals: "role" }} default={bot.data("economy_records", { view: "item", item: row.item_id }).length}
              choices={[{ label: "For good", value: "none" }, { label: "1 hour", value: "3600000" }, { label: "1 day", value: "86400000" },
                { label: "3 days", value: "259200000" }, { label: "1 week", value: "604800000" }, { label: "2 weeks", value: "1209600000" },
                { label: "30 days", value: "2592000000" }, { label: "90 days", value: "7776000000" }, { label: "A year", value: "31536000000" }]}
              hint="Buying it again adds this much more." />
            <Field name="name" label="Name" type="text" max={60} required default={bot.data("economy_records", { view: "item", item: row.item_id }).name} />
            <Field name="price" label="Price" type="number" min={1} max={1000000000} required default={bot.data("economy_records", { view: "item", item: row.item_id }).price} />
            <Field name="description" label="Description" type="text" multiline max={200} default={bot.data("economy_records", { view: "item", item: row.item_id }).description} />
            <Field name="reply" label="Message after buying or using" type="text" multiline max={300} default={bot.data("economy_records", { view: "item", item: row.item_id }).reply} hint="Only the member who buys it sees this." />
            <Field name="limit" label="Each member can buy" type="number" min={0} max={1000000} default={bot.data("economy_records", { view: "item", item: row.item_id }).limit} hint="0 means no limit." />
            <Field name="stock" label="Stock" type="number" min={0} max={1000000} default={bot.data("economy_records", { view: "item", item: row.item_id }).stock} hint="How many are left. Leave empty for no limit." />
            <Field name="economy_only_for" label="Only members with this role can buy" type="role" default={bot.data("economy_records", { view: "item", item: row.item_id }).economy_only_for} hint="Leave empty for anyone." />
          </Form>
          <Button action={bot.method("economy_shop")} args={{ item: row.item_id, what: "delete" }} label="Delete item" tone="danger"
            confirm="It leaves the shop for good. Members keep what they bought.">
            <Text title>Delete {row.name}?</Text>
          </Button>
        </Section>
      )}
    </Window>

    <Window id="job" title="Job">
      {(row) => (
        <Section when={bot.data("economy_records", { view: "job", job: row.job_id }).name}>
          <Text title>{row.name}</Text>
          <Text size="sm">{row.pay_line}</Text>
          <Form action={bot.method("economy_staff")} args={{ what: "job", job: row.job_id }} submit="Save">
            <Field name="name" label="Name" type="text" max={40} required default={bot.data("economy_records", { view: "job", job: row.job_id }).name} />
            <Field name="economy_role" label="Needs this role" type="role" default={bot.data("economy_records", { view: "job", job: row.job_id }).economy_role} hint="Leave empty so anyone can work it." />
            <Field name="low" label="Least pay" type="number" min={0} max={1000000} required default={bot.data("economy_records", { view: "job", job: row.job_id }).low} />
            <Field name="high" label="Most pay" type="number" min={0} max={1000000} required default={bot.data("economy_records", { view: "job", job: row.job_id }).high} />
            <Field name="lines" label="What they do" type="text" multiline max={1000} default={bot.data("economy_records", { view: "job", job: row.job_id }).lines} hint="One line each. Write {coins} where the pay goes." />
          </Form>
          <Button action={bot.method("economy_staff")} args={{ what: "delete_job", job: row.job_id }} label="Delete job" tone="danger"
            confirm="Members who worked it get their next best job, or Odd jobs.">
            <Text title>Delete {row.name}?</Text>
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
