import { Page, Section, Text, Stat, Tabs, Tab, Table, List, Chart, Form, Field, Switch, Button, Person, Tag, DiscordLink, Window, bot } from "@camel/ui";

export default (
  <Page title="Tickets" access="guildAdmin" refresh="live" order={20}>
    <Section columns={4}>
      <Stat label="Waiting on staff" value={bot.data("tickets_overview", { part: "top" }).waiting} format="number" />
      <Stat label="Unclaimed" value={bot.data("tickets_overview", { part: "top" }).unclaimed} format="number" />
      <Stat label="Closed today" value={bot.data("tickets_overview", { part: "top" }).closed_today} format="number" />
      <Stat label="Waiting longest" value={bot.data("tickets_overview", { part: "top" }).longest}
        hint={bot.data("tickets_overview", { part: "top" }).longest_hint} />
    </Section>
    <Text tone="muted">Staff keep handling tickets in Discord with the staff cards. Only people with Manage Server see this page.</Text>

    <Tabs>
      <Tab title="Open" count={bot.data("tickets_overview", { part: "top" }).open}>
        <Text when={bot.data("tickets_overview", { part: "top" }).start_line}>{bot.data("tickets_overview", { part: "top" }).start_line}</Text>
        <Text size="sm" tone="muted" when={!bot.data("tickets_overview", { part: "top" }).start_line}>Waiting on staff first, then unclaimed. Then by priority, and the longest wait first.</Text>
        <Table of={bot.data("tickets_tickets", { view: "open" }).rows} paged limit={10} opens="ticket"
          when={!bot.data("tickets_overview", { part: "top" }).start_line}
          search="Search by name, ID or ticket number"
          filters={[
            { name: "show", label: "Show", choices: [
              { label: "All open", value: "all" }, { label: "Waiting on staff", value: "staff" },
              { label: "Unclaimed", value: "unclaimed" }, { label: "Mine", value: "mine" },
              { label: "Waiting on the member", value: "member" }, { label: "Closing soon", value: "closing" }] },
            { name: "type", label: "Type", choices: "type_choices" },
          ]}
          columns={[
            { key: "ref", label: "Ticket" },
            { key: "stands", label: "Where it stands", tag: "stands_tone" },
            { key: "name", label: "Member", avatar: "avatar" },
            { key: "priority", label: "Priority", tag: "priority_tone" },
            { key: "claimer_id", label: "Has it", format: "user" },
            { key: "type_name", label: "Type" },
          ]}
          empty="No open tickets here. New ones show up as members open them." />
      </Tab>

      <Tab title="Closed">
        <Text when={bot.data("tickets_overview", { part: "top" }).start_line}>{bot.data("tickets_overview", { part: "top" }).start_line}</Text>
        <Text size="sm" tone="muted" when={!bot.data("tickets_overview", { part: "top" }).start_line}>Newest closed first.</Text>
        <Table of={bot.data("tickets_tickets", { view: "closed" }).rows} paged limit={10} opens="ticket"
          when={!bot.data("tickets_overview", { part: "top" }).start_line}
          search="Search by name, ID or ticket number"
          filters={[
            { name: "when", label: "Closed", choices: [
              { label: "Any time", value: "all" }, { label: "Today", value: "today" },
              { label: "The last 7 days", value: "7d" }, { label: "The last 30 days", value: "30d" }] },
            { name: "type", label: "Type", choices: "type_choices" },
            { name: "rating", label: "Rating", choices: [
              { label: "Any rating", value: "all" }, { label: "Rated", value: "rated" }, { label: "1 or 2 stars", value: "low" }] },
          ]}
          columns={[
            { key: "ref", label: "Ticket" },
            { key: "closed_at", label: "Closed", format: "relative" },
            { key: "name", label: "Member", avatar: "avatar" },
            { key: "stars", label: "Rating" },
            { key: "closed_by", label: "Closed by", format: "user" },
            { key: "took", label: "Took", format: "duration" },
            { key: "type_name", label: "Type" },
          ]}
          empty="No closed tickets here." />
      </Tab>

      <Tab title="Stats">
        <Text tone="muted" when={bot.data("tickets_overview", { part: "stats" }).stats_line}>{bot.data("tickets_overview", { part: "stats" }).stats_line}</Text>
        <Section title="Tickets and answer times" description="Answer times start when a ticket reached staff, after the AI if it answered first."
          when={!bot.data("tickets_overview", { part: "stats" }).stats_line}>
          <Table of={bot.data("tickets_overview", { part: "stats" }).periods}
            columns={[
              { key: "label", label: "When" },
              { key: "opened", label: "Opened", format: "number", align: "end" },
              { key: "closed", label: "Closed", format: "number", align: "end" },
              { key: "first_half", label: "Half answered in", format: "duration", align: "end" },
              { key: "first_most", label: "9 in 10 answered in", format: "duration", align: "end" },
              { key: "close_half", label: "Half closed in", format: "duration", align: "end" },
              { key: "rating", label: "Rating", align: "end" },
            ]} />
          <Text size="sm" tone="muted" when={bot.data("tickets_overview", { part: "stats" }).ai_line}>{bot.data("tickets_overview", { part: "stats" }).ai_line}</Text>
        </Section>
        <Chart of={bot.data("tickets_overview", { part: "stats" }).days} kind="bar" x="day" y={["opened", "closed"]}
          names={{ opened: "Opened", closed: "Closed" }} label="Tickets a day, last 30 days" when={!bot.data("tickets_overview", { part: "stats" }).stats_line} />
        <Section title="Open now, by type" when={!bot.data("tickets_overview", { part: "stats" }).stats_line}>
          <Table of={bot.data("tickets_overview", { part: "stats" }).by_type}
            columns={[
              { key: "type", label: "Type" },
              { key: "open", label: "Open", format: "number", align: "end" },
              { key: "waiting", label: "Waiting on staff", format: "number", align: "end" },
              { key: "unclaimed", label: "Unclaimed", format: "number", align: "end" },
            ]} />
        </Section>
        <Section title="Staff, last 30 days" when={!bot.data("tickets_overview", { part: "stats" }).stats_line}>
          <Table of={bot.data("tickets_overview", { part: "stats" }).staff}
            columns={[
              { key: "user_id", label: "Staff", format: "user" },
              { key: "helped", label: "Helped with", format: "number", align: "end" },
              { key: "closed", label: "Closed", format: "number", align: "end" },
              { key: "rating", label: "Rating", align: "end" },
            ]}
            empty="No staff wrote in a ticket in the last 30 days." />
          <Text size="sm" tone="muted">Most helped first. A rating counts for whoever had the ticket, else the first to answer it.</Text>
        </Section>
        <Text size="sm" tone="muted" when={bot.data("tickets_overview", { part: "stats" }).cap_line}>{bot.data("tickets_overview", { part: "stats" }).cap_line}</Text>
      </Tab>

      <Tab title="Settings">
        <Section title="Needs fixing" when={bot.data("tickets_overview", { part: "setup" }).problems}>
          <List of={bot.data("tickets_overview", { part: "setup" }).problems}>
            {(problem) => (
              <Section>
                <Text tone="warning">{problem.text}</Text>
                <Text format="channel" when={problem.channel}>{problem.channel}</Text>
                <Text size="sm" tone="muted" format="relative">{problem.at}</Text>
              </Section>
            )}
          </List>
        </Section>

        <Section title="Your pings">
          <Switch label="Ping me for new tickets" value={bot.data("tickets_overview", { part: "setup" }).pinged}
            hint={bot.data("tickets_overview", { part: "setup" }).ping_line}
            action={bot.method("tickets_act")} args={{ action: "pings" }}
            when={bot.data("tickets_overview", { part: "setup" }).can_ping} />
          <Text tone="muted" when={bot.data("tickets_overview", { part: "setup" }).no_ping_line}>{bot.data("tickets_overview", { part: "setup" }).no_ping_line}</Text>
        </Section>

        <Section title="Who handles tickets" description="The server's owner and the staff roles in General settings can handle every ticket too.">
          <Form action={bot.method("tickets_setup")} args={{ action: "settings", form: "staff" }} submit="Save">
            <Field name="tickets_staffRoles" label="Ticket staff" type="role" multiple max={10}
              default={bot.data("tickets_overview", { part: "setup" }).staffRoles}
              hint="They can join, claim, close and add people." />
            <Field name="tickets_logChannel" label="Staff channel" type="channel" channelTypes={["text"]}
              default={bot.data("tickets_overview", { part: "setup" }).logChannel}
              hint="Keep it staff-only. New tickets show up here with buttons to join them. If it's empty, pinged staff are added to each ticket." />
            <Field name="tickets_transcriptChannel" label="Transcripts channel" type="channel" channelTypes={["text"]}
              default={bot.data("tickets_overview", { part: "setup" }).transcriptChannel}
              hint="Keep it staff-only. If it's empty, transcripts go to the staff channel." />
          </Form>
        </Section>

        <Section title="Ticket types">
          <Table of={bot.data("tickets_overview", { part: "setup" }).types}
            columns={[
              { key: "type", label: "Type" },
              { key: "form_line", label: "Form" },
              { key: "handled_by", label: "Handled by", format: "markdown" },
            ]}>
            {(row) => (
              <Button action={bot.method("tickets_setup")} args={{ action: "team", type: row.id }} label="Change team"
                confirm="Leave it empty and Ticket staff handle them." submit="Save team">
                <Text title>Who handles {row.type} tickets?</Text>
                <Field name="tickets_team" label="Team" type="role" multiple max={10} default={row.team} />
              </Button>
            )}
          </Table>
          <Text tone="muted">To add a ticket type or change its questions, ask camel-builder.</Text>
        </Section>

        <Section title="Who's pinged" fold>
          <Text size="sm" tone="muted">A new ticket pings the staff of its type who turned on Ping me.</Text>
          <Table of={bot.data("tickets_overview", { part: "pinged" }).pinged_types}
            columns={[
              { key: "type", label: "Type" },
              { key: "pinged", label: "Pinged", format: "markdown" },
            ]} />
        </Section>

        <Section title="Panels" description="Members press a button on a panel to open a ticket. Post it in a channel they can see.">
          <List of={bot.data("tickets_overview", { part: "setup" }).panels}>
            {(row) => (
              <Section>
                <Text>{row.title}</Text>
                <Text size="sm" tone="muted">{row.offers_line}</Text>
                <Button action={bot.method("tickets_setup")} args={{ action: "panel", panel: row.id }} label="Post this panel"
                  confirm="If it's in that channel already, it's updated instead." submit="Post it">
                  <Text title>Post this panel?</Text>
                  <Text>{row.title}</Text>
                  <Field name="tickets_channel" label="Channel" type="channel" channelTypes={["text"]} required />
                </Button>
              </Section>
            )}
          </List>
        </Section>

        <Section title="Posted panels" description="Where a panel is up now, newest first.">
          <List of={bot.data("tickets_overview", { part: "setup" }).posted} empty="No panel is posted yet. Post one above.">
            {(row) => (
              <Section>
                <Text format="channel">{row.channel_id}</Text>
                <Text size="sm" tone="muted">{row.panel_title}</Text>
                <Text size="sm" tone="muted" format="relative">{row.posted_at}</Text>
                <Tag text="Out of date" tone="warning" when={row.stale} />
                <DiscordLink channel={row.channel_id} message={row.message_id} label="Go to the panel" />
                <Button action={bot.method("tickets_setup")} args={{ action: "panel", message: row.message_id }} label="Update panel"
                  when={row.stale} />
              </Section>
            )}
          </List>
        </Section>

        <Section title="Where tickets open">
          <Form action={bot.method("tickets_setup")} args={{ action: "settings", form: "opening" }} submit="Save">
            <Field name="where" label="Tickets are" type="select" default={bot.data("tickets_overview", { part: "setup" }).where}
              choices={[{ label: "Private threads in the panel's channel", value: "thread" }, { label: "Private channels", value: "channel" }]}
              hint="Changing this doesn't move tickets already open." />
            <Field name="tickets_category" label="Category for ticket channels" type="channel" channelTypes={["category"]}
              default={bot.data("tickets_overview", { part: "setup" }).category} showIf={{ key: "where", equals: "channel" }}
              hint="If it's empty, they go at the top of the channel list." />
            <Field name="tickets_deleteAfter" label="Delete closed channels after" type="duration" min={3600000} max={2592000000}
              default={bot.data("tickets_overview", { part: "setup" }).deleteAfter} showIf={{ key: "where", equals: "channel" }} required
              hint="Until then they can reopen it, rate it or get a copy." />
            <Field name="maxOpen" label="Open tickets per type" type="number" min={1} max={5} required
              default={bot.data("tickets_overview", { part: "setup" }).maxOpen}
              hint="How many tickets of one type a person may have open at once." />
            <Field name="tickets_blockedRole" label="Can't open tickets" type="role"
              default={bot.data("tickets_overview", { part: "setup" }).blockedRole}
              hint="Give this role to someone who abuses tickets." />
          </Form>
        </Section>

        <Section title="Ping a role" when={bot.data("tickets_overview", { part: "setup" }).role_pings}>
          <Form action={bot.method("tickets_setup")} args={{ action: "settings", form: "ping" }} submit="Save">
            <Field name="tickets_pingRole" label="Ping a role" type="role"
              default={bot.data("tickets_overview", { part: "setup" }).pingRole}
              hint="Pinged in the staff channel for every new ticket. The role must let anyone mention it." />
          </Form>
          <Text tone="warning" when={bot.data("tickets_overview", { part: "setup" }).ping_role_line}>{bot.data("tickets_overview", { part: "setup" }).ping_role_line}</Text>
        </Section>

        <Section title="When tickets go quiet">
          <Form action={bot.method("tickets_setup")} args={{ action: "settings", form: "quiet" }} submit="Save">
            <Field name="tickets_remindStaff" label="Remind staff after" type="duration" min={0} max={604800000} required
              default={bot.data("tickets_overview", { part: "setup" }).remindStaff}
              hint="Sooner for urgent tickets, later for low ones. 0 turns reminders off." />
            <Field name="tickets_quietClose" label="Close quiet tickets after" type="duration" min={0} max={2592000000} required
              default={bot.data("tickets_overview", { part: "setup" }).quietClose}
              hint="Counts from the staff's last answer. The member is asked at half. 0 never closes them." />
          </Form>
        </Section>

        <Section title="When a ticket closes">
          <Switch label="Ask for a rating" value={bot.data("tickets_overview", { part: "setup" }).ratings}
            action={bot.method("tickets_setup")} args={{ action: "settings", form: "ratings" }} name="ratings" />
          <Switch label="Transcripts" value={bot.data("tickets_overview", { part: "setup" }).transcripts}
            hint="A file of each closed ticket's messages, for the staff."
            action={bot.method("tickets_setup")} args={{ action: "settings", form: "transcripts" }} name="transcripts" />
        </Section>

        <Section title="AI" description="The AI reads new tickets. It answers only from your FAQ, and a person is always one press away.">
          <Form action={bot.method("tickets_setup")} args={{ action: "settings", form: "ai" }} submit="Save">
            <Field name="ai" label="What the AI does" type="select" default={bot.data("tickets_overview", { part: "setup" }).ai}
              choices={[{ label: "Off", value: "off" }, { label: "Sorts by urgency and sums up closed tickets", value: "sort" },
                { label: "Also answers first from your FAQ", value: "answer" }]} />
          </Form>
          <Text tone="muted" when={bot.data("tickets_overview", { part: "setup" }).faq_empty_line}>{bot.data("tickets_overview", { part: "setup" }).faq_empty_line}</Text>
          <Text tone="muted" when={bot.data("tickets_overview", { part: "setup" }).helpdesk_line}>{bot.data("tickets_overview", { part: "setup" }).helpdesk_line}</Text>
        </Section>

        <Section title="Your FAQ" description="The AI answers only from this. Write it as you'd tell a new member."
          when={bot.data("tickets_overview", { part: "setup" }).faq_here}>
          <Form action={bot.method("tickets_setup")} args={{ action: "faq" }} submit="Save FAQ">
            <Field name="faq" label="Questions and answers" type="text" multiline max={4000}
              default={bot.data("tickets_overview", { part: "setup" }).faq_text} />
            <Field name="tickets_faqChannel" label="FAQ channel" type="channel" channelTypes={["text"]}
              default={bot.data("tickets_overview", { part: "setup" }).faqChannel}
              hint="The AI also reads its newest 50 messages. Add the bot to it. Embeds can't be read." />
          </Form>
        </Section>
      </Tab>
    </Tabs>

    <Window id="ticket" title="Ticket">
      {(row) => (
        <Section>
          <Text title>{row.title}</Text>
          <Person name={row.name} avatar={row.avatar} time={row.opened_at} detail="Opened it" />
          <Tag text="Type removed" tone="muted" when={row.removed} />
          <Section columns={1} when={bot.data("tickets_ticket", { number: row.number }).stands_line}>
            <Section title="Where it stands" fact>
              <Text>{bot.data("tickets_ticket", { number: row.number }).stands_line}</Text>
            </Section>
          </Section>
          <Section title="Priority" fact when={bot.data("tickets_ticket", { number: row.number }).priority_tag}>
            <Tag text={bot.data("tickets_ticket", { number: row.number }).priority_tag} tone={bot.data("tickets_ticket", { number: row.number }).priority_tone} />
          </Section>
          <Section title="Has it" fact when={bot.data("tickets_ticket", { number: row.number }).claimer_id}>
            <Text format="user">{bot.data("tickets_ticket", { number: row.number }).claimer_id}</Text>
          </Section>
          <Section title="Has it" fact when={bot.data("tickets_ticket", { number: row.number }).has_line}>
            <Text>{bot.data("tickets_ticket", { number: row.number }).has_line}</Text>
          </Section>
          <Section title="First answer" fact>
            <Text>{bot.data("tickets_ticket", { number: row.number }).first_line}</Text>
          </Section>
          <DiscordLink channel={bot.data("tickets_ticket", { number: row.number }).channel_id} label="Go to the ticket"
            when={bot.data("tickets_ticket", { number: row.number }).channel_id} />
          <Text tone="muted" when={bot.data("tickets_ticket", { number: row.number }).gone_line}>{bot.data("tickets_ticket", { number: row.number }).gone_line}</Text>

          <Section title="How it ended" when={bot.data("tickets_ticket", { number: row.number }).closed_at}>
            <Section title="Closed" fact>
              <Text format="relative">{bot.data("tickets_ticket", { number: row.number }).closed_at}</Text>
            </Section>
            <Section title="Closed by" fact when={bot.data("tickets_ticket", { number: row.number }).closed_by}>
              <Text format="user">{bot.data("tickets_ticket", { number: row.number }).closed_by}</Text>
            </Section>
            <Section title="Took" fact>
              <Text>{bot.data("tickets_ticket", { number: row.number }).took_line}</Text>
            </Section>
            <Section title="Rating" fact when={bot.data("tickets_ticket", { number: row.number }).rating_line}>
              <Text>{bot.data("tickets_ticket", { number: row.number }).rating_line}</Text>
            </Section>
            <Section columns={1}>
              <Section title="Reason" fact when={bot.data("tickets_ticket", { number: row.number }).reason}>
                <Text>{bot.data("tickets_ticket", { number: row.number }).reason}</Text>
              </Section>
              <Section title="Outcome" fact when={bot.data("tickets_ticket", { number: row.number }).outcome}>
                <Text>{bot.data("tickets_ticket", { number: row.number }).outcome}</Text>
              </Section>
              <Section title="Their comment" fact when={bot.data("tickets_ticket", { number: row.number }).rating_note}>
                <Text>{bot.data("tickets_ticket", { number: row.number }).rating_note}</Text>
              </Section>
            </Section>
            <Section title="Summary" when={bot.data("tickets_ticket", { number: row.number }).summary}>
              <Text>{bot.data("tickets_ticket", { number: row.number }).summary}</Text>
              <Text size="sm" tone="muted">Written by AI from the ticket, staff notes included. It can be wrong.</Text>
            </Section>
            <DiscordLink channel={bot.data("tickets_ticket", { number: row.number }).transcript_channel}
              message={bot.data("tickets_ticket", { number: row.number }).transcript_message} label="Go to the transcript"
              when={bot.data("tickets_ticket", { number: row.number }).transcript_message} />
            <Text size="sm" tone="muted" when={bot.data("tickets_ticket", { number: row.number }).transcript_line}>{bot.data("tickets_ticket", { number: row.number }).transcript_line}</Text>
          </Section>

          <Section title="What they wrote" when={bot.data("tickets_ticket", { number: row.number }).wrote}>
            <Text size="sm" tone="muted" when={bot.data("tickets_ticket", { number: row.number }).heading}>{bot.data("tickets_ticket", { number: row.number }).heading}</Text>
            <List of={bot.data("tickets_ticket", { number: row.number }).answers} when={bot.data("tickets_ticket", { number: row.number }).answers}>
              {(answer) => (
                <Section title={answer.label}>
                  <Text>{answer.value}</Text>
                </Section>
              )}
            </List>
            <List of={bot.data("tickets_ticket", { number: row.number }).lines} when={bot.data("tickets_ticket", { number: row.number }).lines}>
              {(line) => <Text>{line.text}</Text>}
            </List>
            <Text size="sm" tone="muted" when={bot.data("tickets_ticket", { number: row.number }).files_line}>{bot.data("tickets_ticket", { number: row.number }).files_line}</Text>
          </Section>

          <Section title="Notes for staff">
            <Text size="sm" tone="muted" when={bot.data("tickets_ticket", { number: row.number }).notes_line}>{bot.data("tickets_ticket", { number: row.number }).notes_line}</Text>
            <Text tone="muted" when={bot.data("tickets_ticket", { number: row.number }).notes_hidden_line}>{bot.data("tickets_ticket", { number: row.number }).notes_hidden_line}</Text>
            <List of={bot.data("tickets_ticket", { number: row.number }).notes} when={!bot.data("tickets_ticket", { number: row.number }).notes_hidden_line}
              empty="No notes. The member never sees notes.">
              {(note) => (
                <Section>
                  <Person name={note.name} avatar={note.avatar} time={note.at} />
                  <Text>{note.text}</Text>
                </Section>
              )}
            </List>
            <Button action={bot.method("tickets_act")} args={{ action: "note", number: row.number }} label="Add a note"
              when={bot.data("tickets_ticket", { number: row.number }).can_note} confirm="The member never sees notes." submit="Save note">
              <Text title>Note on ticket {row.ref}</Text>
              <Field name="note" label="Your note" type="text" multiline max={1000} required />
            </Button>
          </Section>

          <Section>
            <Section title="Messages" fold>
              <Text size="sm" tone="muted">{bot.data("tickets_ticket", { number: row.number, part: "messages" }).messages_line}</Text>
              <List of={bot.data("tickets_ticket", { number: row.number, part: "messages" }).messages} when={bot.data("tickets_ticket", { number: row.number, part: "messages" }).messages}>
                {(message) => (
                  <Section>
                    <Person name={message.name} avatar={message.avatar} time={message.at} detail={message.detail} />
                    <Text when={message.text}>{message.text}</Text>
                    <Text size="sm" tone="muted" when={message.files_line}>{message.files_line}</Text>
                  </Section>
                )}
              </List>
            </Section>
          </Section>

          <Section title="People">
            <List of={bot.data("tickets_ticket", { number: row.number }).people}>
              {(person) => (
                <Section>
                  <Text format="user">{person.user_id}</Text>
                  <Text size="sm" tone="muted">{person.role_line}</Text>
                  <Button action={bot.method("tickets_act")} args={{ action: "remove", number: person.number, member: person.member }}
                    label="Remove from ticket" tone="danger" when={person.can_remove} confirm="They can't see the ticket any more. It says so in the ticket." submit="Remove">
                    <Text title>Remove this person from ticket {person.ref}?</Text>
                    <Text format="user">{person.user_id}</Text>
                  </Button>
                </Section>
              )}
            </List>
            <Button action={bot.method("tickets_act")} args={{ action: "add", number: row.number }} label="Add someone"
              when={bot.data("tickets_ticket", { number: row.number }).can_add} confirm="They can see the ticket and write in it. It says so in the ticket." submit="Add them">
              <Text title>Add someone to ticket {row.ref}?</Text>
              <Field name="tickets_member" label="Who" type="member" required />
            </Button>
          </Section>

          <Section title="Their other tickets">
            <Text size="sm" tone="muted" when={bot.data("tickets_ticket", { number: row.number }).others_line}>{bot.data("tickets_ticket", { number: row.number }).others_line}</Text>
            <List of={bot.data("tickets_tickets", { view: "member", member: row.opener_id, except: row.number }).rows} paged limit={5}
              empty="This is their only ticket.">
              {(other) => (
                <Section>
                  <Text>{other.title}</Text>
                  <Text size="sm" tone="muted">{other.stands}</Text>
                  <Text size="sm" tone="muted">{other.opened_line}</Text>
                </Section>
              )}
            </List>
          </Section>

          <Text tone="muted" when={bot.data("tickets_ticket", { number: row.number }).missing_line}>{bot.data("tickets_ticket", { number: row.number }).missing_line}</Text>
          <Button action={bot.method("tickets_act")} args={{ action: "join", number: row.number }} label="Join to help"
            when={bot.data("tickets_ticket", { number: row.number }).can_join} />
          <Button action={bot.method("tickets_act")} args={{ action: "claim", number: row.number }} label="Claim"
            when={bot.data("tickets_ticket", { number: row.number }).can_claim} />
          <Button action={bot.method("tickets_act")} args={{ action: "take", number: row.number }} label="Take it over"
            when={bot.data("tickets_ticket", { number: row.number }).can_take} confirm="You'll have it instead." submit="Take it over">
            <Text title>Take over ticket {row.ref}?</Text>
            <Text>{bot.data("tickets_ticket", { number: row.number }).take_line}</Text>
          </Button>
          <Button action={bot.method("tickets_act")} args={{ action: "unclaim", number: row.number }} label="Unclaim"
            when={bot.data("tickets_ticket", { number: row.number }).can_unclaim} />
          <Button action={bot.method("tickets_act")} args={{ action: "priority", number: row.number }} label="Priority"
            when={bot.data("tickets_ticket", { number: row.number }).can_priority} confirm="Reminders follow the priority." submit="Save">
            <Text title>Priority of ticket {row.ref}</Text>
            <Field name="priority" label="Priority" type="select" default={bot.data("tickets_ticket", { number: row.number }).priority}
              choices={[{ label: "Low", value: 0 }, { label: "Normal", value: 1 }, { label: "High", value: 2 }, { label: "Urgent", value: 3 }]} />
          </Button>
          <Button action={bot.method("tickets_act")} args={{ action: "move", number: row.number }} label="Move"
            when={bot.data("tickets_ticket", { number: row.number }).can_move} confirm="That type's team takes it over and is pinged." submit="Move it">
            <Text title>Move ticket {row.ref}?</Text>
            <Field name="to" label="Move it to" type="select" choices={bot.data("tickets_ticket", { number: row.number }).move_choices} required />
          </Button>
          <Button action={bot.method("tickets_act")} args={{ action: "close", number: row.number }} label="Close" tone="danger"
            when={bot.data("tickets_ticket", { number: row.number }).can_close} confirm="Everyone in the ticket sees the reason." submit="Close it">
            <Text title>Close ticket {row.ref}?</Text>
            <Text>{bot.data("tickets_ticket", { number: row.number }).close_line}</Text>
            <Field name="how" label="When" type="select" default="now" choices={bot.data("tickets_ticket", { number: row.number }).close_choices} />
            <Field name="reason" label="Reason" type="text" max={200} />
          </Button>
          <Button action={bot.method("tickets_act")} args={{ action: "reopen", number: row.number }} label="Reopen"
            when={bot.data("tickets_ticket", { number: row.number }).can_reopen} confirm="It waits on staff again, and they're told." submit="Reopen it">
            <Text title>Reopen ticket {row.ref}?</Text>
            <Text>{bot.data("tickets_ticket", { number: row.number }).reopen_line}</Text>
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
