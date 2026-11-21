import { Page, Section, Text, Stat, Tabs, Tab, Table, List, Form, Field, Switch, Button, Person, Tag, DiscordLink, Window, Message, bot } from "@camel/ui";

export default (
  <Page title="Applications" access="guildAdmin" refresh="live" order={62}>
    <Section columns={4}>
      <Stat label="Waiting" value={bot.data("applications_overview").waiting} format="number" hint={bot.data("applications_overview").waiting_hint} />
      <Stat label="Waiting longest" value={bot.data("applications_overview").oldest_ms} format="duration" hint={bot.data("applications_overview").oldest_hint} />
      <Stat label="Accepted in 30 days" value={bot.data("applications_overview").accepted} format="number" hint={bot.data("applications_overview").denied_hint} />
      <Stat label="Time to decide" value={bot.data("applications_overview").decide_ms} format="duration" hint={bot.data("applications_overview").decide_hint} />
    </Section>
    <Text tone="muted" when={bot.data("applications_overview").help_line}>{bot.data("applications_overview").help_line}</Text>

    <List of={bot.data("applications_overview").problems} when={bot.data("applications_overview").problems}>
      {(problem) => (
        <Section>
          <Text tone="warning">{problem.text}</Text>
          <Text size="sm" format="channel" when={problem.channel}>{problem.channel}</Text>
          <Text size="sm" tone="muted" format="relative">{problem.at}</Text>
        </Section>
      )}
    </List>

    <Section title="Review cards missing" tone="warning" when={bot.data("applications_overview").no_cards}>
      <Text>{bot.data("applications_overview").no_cards_line}</Text>
      <Button action={bot.method("applications_review")} args={{ action: "repost" }} label="Post the review cards" />
    </Section>

    <Tabs>
      <Tab title="Waiting" count={bot.data("applications_overview").waiting}>
        <Text tone="warning" when={bot.data("applications_overview").no_panel_line}>{bot.data("applications_overview").no_panel_line}</Text>
        <List of={bot.data("applications_list", { view: "waiting" }).rows} paged limit={10} opens="app"
          search="Search by name, ID or number"
          filters={[
            { name: "position", label: "Position", choices: "positions" },
            { name: "show", label: "Show", choices: [
              { label: "Waiting and interviews", value: "open" }, { label: "Waiting", value: "waiting" }, { label: "Interviews", value: "interview" }] },
            { name: "order", label: "Order", choices: [{ label: "Oldest first", value: "oldest" }, { label: "Newest first", value: "newest" }] },
          ]}
          empty="Nothing waits here. New applications show up here and in the review channel.">
          {(row) => (
            <Section>
              <Person name={row.name} avatar={row.avatar} time={row.sent_at} />
              <Tag text={row.tag} tone={row.tone} />
              <Text size="sm">{row.position}</Text>
              <Text size="sm" tone="muted" when={row.votes_line}>{row.votes_line}</Text>
              <Text size="sm" tone="muted" when={row.ai_line}>{row.ai_line}</Text>
              <Text size="sm" tone="muted" when={row.history_line}>{row.history_line}</Text>
            </Section>
          )}
        </List>
        <Table of={bot.data("applications_overview").positions} when={bot.data("applications_overview").many_positions}
          columns={[
            { key: "title", label: "Position" },
            { key: "waiting", label: "Waiting", format: "number" },
            { key: "oldest_ms", label: "Waiting longest", format: "duration" },
            { key: "accepted", label: "Accepted in 30 days", format: "number" },
            { key: "decide_ms", label: "Time to decide", format: "duration" },
          ]} />
        <Switch label="Ping me for new ones" value={bot.data("applications_overview").pinged} action={bot.method("applications_review")}
          args={{ action: "pings" }} hint={bot.data("applications_overview").ping_hint} />
      </Tab>

      <Tab title="History">
        <List of={bot.data("applications_list", { view: "history" }).rows} paged limit={10} opens="app"
          search="Search by name, ID or number"
          filters={[
            { name: "outcome", label: "Outcome", choices: [
              { label: "Everything", value: "all" }, { label: "Still open", value: "open" }, { label: "Accepted", value: "accepted" },
              { label: "Denied", value: "denied" }, { label: "Withdrawn", value: "withdrawn" }] },
            { name: "position", label: "Position", choices: "positions" },
            { name: "when", label: "Sent", choices: [
              { label: "Any time", value: "all" }, { label: "The last 30 days", value: "30d" },
              { label: "The last 90 days", value: "90d" }, { label: "The last year", value: "year" }] },
          ]}
          empty="No applications yet. Sent ones show up here, and decided ones are kept a year.">
          {(row) => (
            <Section>
              <Person name={row.name} avatar={row.avatar} time={row.sent_at} />
              <Tag text={row.tag} tone={row.tone} />
              <Text size="sm">{row.position}</Text>
              <Text size="sm" tone="muted" when={row.decided_line}>{row.decided_line}</Text>
              <Text quote when={row.reason}>{row.reason}</Text>
              <Text size="sm" tone="muted" when={row.deleted_line}>{row.deleted_line}</Text>
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Positions">
        <Text tone="muted">Members apply for these on the panel. Press one to change what it asks, the roles it gives and who reviews it.</Text>
        <Button action={bot.method("applications_position")} args={{ action: "new" }} label="New position"
          disabled={bot.data("applications_setup").full} confirm="It's open on the panel as soon as it's made. Check its questions next." submit="Make it">
          <Text title>New position</Text>
          <Field name="preset" label="Start from" type="select" choices={bot.data("applications_setup").presets} default="blank" />
          <Field name="name" label="Name" type="text" max={40} hint="Leave it empty to use the name of what you start from." />
          <Field name="applications_emoji" label="Emoji" type="emoji" />
          <Field name="description" label="What it's about" type="text" multiline max={200} />
          <Field name="criteria" label="What staff look for" type="text" multiline max={500} hint="The AI notes judge answers against this." />
        </Button>
        <Text size="sm" tone="muted" when={bot.data("applications_setup").full_line}>{bot.data("applications_setup").full_line}</Text>
        <Button action={bot.method("applications_position")} args={{ action: "panel" }} label="Post the panel"
          confirm="Members press Apply on it. It changes by itself when positions do." submit="Post it">
          <Text title>Post the panel</Text>
          <Field name="applications_panelChannel" label="Channel" type="channel" channelTypes={["text"]} required />
        </Button>
        <Text size="sm" tone="muted" when={bot.data("applications_setup").panel_line}>{bot.data("applications_setup").panel_line}</Text>
        <DiscordLink channel={bot.data("applications_setup").panel_channel} message={bot.data("applications_setup").panel_message} label="Open the panel"
          when={bot.data("applications_setup").panel_message} />
        <List of={bot.data("applications_setup").positions} opens="position" empty="No positions. Make one with New position so members can apply.">
          {(row) => (
            <Section>
              <Text>{row.title}</Text>
              <Tag text="Closed" tone="muted" when={!row.open} />
              <Text size="sm" tone="muted">{row.facts_line}</Text>
              <Text size="sm" tone="muted">{row.who_line}</Text>
              <Text size="sm" tone="muted" when={row.origin_line}>{row.origin_line}</Text>
              <Switch label="Open" value={row.open} action={bot.method("applications_position")} args={{ action: "open", position: row.id }} />
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Settings">
        <Section title="Reviewing">
          <Form action={bot.method("applications_settings")} args={{ part: "reviewing" }} submit="Save">
            <Field name="applications_reviewChannel" label="Review channel" type="channel" channelTypes={["text"]}
              default={bot.data("applications_setup").settings.reviewChannel} hint="New applications go here. Keep it staff-only. With none, posting the panel makes one." />
            <Field name="applications_reviewerRoles" label="Reviewer roles" type="role" multiple max={10}
              default={bot.data("applications_setup").settings.reviewerRoles} hint="They may vote, decide and see records. A position can have its own. With none, the staff roles review, and with no staff roles either, the server's owner and whoever posted the panel." />
            <Field name="applications_pingRole" label="Ping a role" type="role"
              default={bot.data("applications_setup").settings.pingRole} hint="Pinged for each new application and its reminder. Off until you pick one." />
            <Field name="applications_remindAfter" label="Remind reviewers after" type="duration" min={0} max={2592000000}
              default={bot.data("applications_setup").settings.remindAfter} hint="When an application waits this long, the bot reminds the reviewers who asked for pings, and the role you ping, once. 0 turns it off." />
          </Form>
          <Text tone="warning" when={bot.data("applications_setup").ping_line}>{bot.data("applications_setup").ping_line}</Text>
          <Switch label="AI notes" value={bot.data("applications_setup").settings.aiNotes} action={bot.method("applications_settings")} name="aiNotes"
            args={{ part: "ai" }} hint="Scores answers against what staff look for and flags low-effort or copied ones. It never decides. When it's off, no AI reads anything people write here." />
        </Section>

        <Section title="Applying">
          <Form action={bot.method("applications_settings")} args={{ part: "applying" }} submit="Save">
            <Field name="applications_blockedRoles" label="Can't apply roles" type="role" multiple max={10}
              default={bot.data("applications_setup").settings.blockedRoles} hint="Members with one of these can't apply for anything." />
            <Field name="atOnce" label="Applications at once" type="select" default={bot.data("applications_setup").settings.atOnce}
              choices={[{ label: "One at a time", value: "one" }, { label: "One per position", value: "perPosition" }]} />
            <Field name="applications_reapplyWait" label="Wait after a no" type="duration" min={0} max={31536000000}
              default={bot.data("applications_setup").settings.reapplyWait} hint="After a no, before they can apply for that position again." />
            <Field name="applications_timeToFinish" label="Time to finish" type="duration" min={3600000} max={2592000000}
              default={bot.data("applications_setup").settings.timeToFinish} hint="How long someone has to finish after their last answer." />
          </Form>
        </Section>

        <Section title="The panel">
          <Form action={bot.method("applications_settings")} args={{ part: "panel" }} submit="Save">
            <Field name="panelTitle" label="Panel title" type="text" max={100} required default={bot.data("applications_setup").settings.panelTitle} />
            <Field name="panelText" label="Panel text" type="text" multiline max={500} required default={bot.data("applications_setup").settings.panelText} />
            <Message live of={bot.data("applications_setup", { part: "panel" }).panel} />
          </Form>
        </Section>

        <Section title="Welcome post">
          <Form action={bot.method("applications_settings")} args={{ part: "welcome" }} submit="Save">
            <Field name="applications_announceChannel" label="Welcome accepted members in" type="channel" channelTypes={["text", "announcement"]}
              default={bot.data("applications_setup").settings.announceChannel} hint="No welcome post until you pick a channel." />
            <Field name="announceText" label="Welcome message" type="text" multiline max={300} required
              default={bot.data("applications_setup").settings.announceText} hint="{user} mentions them, {name} is their name, {position} the position. Words between ** and ** show in bold." />
            <Message live of={bot.data("applications_setup", { part: "welcome" }).welcome} />
          </Form>
        </Section>

        <Section title="Keeping answers">
          <Form action={bot.method("applications_settings")} args={{ part: "keeping" }} submit="Save"
            confirm="Answers older than this after a decision are deleted within the hour.">
            <Field name="applications_keepAnswers" label="Keep answers for" type="duration" min={604800000} max={31536000000}
              default={bot.data("applications_setup").settings.keepAnswers} hint="After a decision, answers, AI notes, votes, notes and the thread are deleted. The outcome and its reason stay a year." />
          </Form>
        </Section>
        <Text tone="muted" when={bot.data("applications_setup").general_line}>{bot.data("applications_setup").general_line}</Text>
      </Tab>
    </Tabs>

    <Window id="app" title="Application">
      {(row) => (
        <Section>
          <Person name={row.name} avatar={row.avatar} />
          <Section title="Position" fact>
            <Text>{bot.data("applications_app", { app: row.number }).position}</Text>
          </Section>
          <Section title="Where it stands" fact>
            <Tag text={bot.data("applications_app", { app: row.number }).tag} tone={bot.data("applications_app", { app: row.number }).tone} />
          </Section>
          <Section title="Sent" fact>
            <Text format="date">{bot.data("applications_app", { app: row.number }).sent_at}</Text>
          </Section>
          <Section title="Number" fact>
            <Text>{bot.data("applications_app", { app: row.number }).number}</Text>
          </Section>
          <Section title="Account made" fact>
            <Text format="date">{bot.data("applications_app", { app: row.number }).account_at}</Text>
          </Section>
          <Section title="Joined" fact when={bot.data("applications_app", { app: row.number }).joined_at}>
            <Text format="date">{bot.data("applications_app", { app: row.number }).joined_at}</Text>
          </Section>
          <Text size="sm" tone="muted">{bot.data("applications_app", { app: row.number }).about_line}</Text>

          <Section title="AI notes" when={bot.data("applications_app", { app: row.number }).ai_line}>
            <Text>{bot.data("applications_app", { app: row.number }).ai_line}</Text>
            <Text quote when={bot.data("applications_app", { app: row.number }).ai_summary}>{bot.data("applications_app", { app: row.number }).ai_summary}</Text>
            <Text size="sm" tone="muted" when={bot.data("applications_app", { app: row.number }).ai_done}>AI notes help you read faster. They can be wrong, and they never decide.</Text>
            <Button action={bot.method("applications_review")} args={{ app: row.number, action: "ai" }} label="Try AI notes again"
              when={bot.data("applications_app", { app: row.number }).can_retry_ai} />
          </Section>

          <Section title="Answers" when={bot.data("applications_app", { app: row.number }).has_answers}>
            <List of={bot.data("applications_app", { app: row.number, part: "answers" }).rows} paged limit={10} empty="No answers.">
              {(answer) => (
                <Section title={answer.question}>
                  <Text size="sm" tone="muted" when={answer.fit_line}>{answer.fit_line}</Text>
                  <Text size="sm" tone="warning" when={answer.flags_line}>{answer.flags_line}</Text>
                  <Text quote when={answer.answer}>{answer.answer}</Text>
                  <Text size="sm" tone="muted" when={answer.skipped}>Skipped.</Text>
                  <Text size="sm" tone="muted" when={answer.files_line}>{answer.files_line}</Text>
                  <DiscordLink channel={answer.thread_id} message={answer.message_id} label="Open the message" when={answer.files_line} />
                </Section>
              )}
            </List>
          </Section>
          <Text size="sm" tone="muted" when={bot.data("applications_app", { app: row.number }).deleted_line}>{bot.data("applications_app", { app: row.number }).deleted_line}</Text>

          <Section title="Votes and notes" when={bot.data("applications_app", { app: row.number }).has_review}>
            <Text when={bot.data("applications_app", { app: row.number }).votes_line}>{bot.data("applications_app", { app: row.number }).votes_line}</Text>
            <Text size="sm" tone="muted" when={bot.data("applications_app", { app: row.number }).my_vote_line}>{bot.data("applications_app", { app: row.number }).my_vote_line}</Text>
            <List of={bot.data("applications_app", { app: row.number }).voters} when={bot.data("applications_app", { app: row.number }).voters}>
              {(voter) => (
                <Section>
                  <Text size="sm" format="user">{voter.user_id}</Text>
                  <Tag text={voter.tag} tone={voter.tone} />
                </Section>
              )}
            </List>
            <List of={bot.data("applications_app", { app: row.number, part: "notes" }).rows} paged limit={5} when={bot.data("applications_app", { app: row.number }).has_notes}>
              {(note) => (
                <Section>
                  <Text size="sm" format="user">{note.user_id}</Text>
                  <Text quote>{note.text}</Text>
                  <Text size="sm" tone="muted" format="relative">{note.at}</Text>
                </Section>
              )}
            </List>
            <Button action={bot.method("applications_review")} args={{ app: row.number, action: "for" }} label={bot.data("applications_app", { app: row.number }).vote_for_label}
              when={bot.data("applications_app", { app: row.number }).can_vote} />
            <Button action={bot.method("applications_review")} args={{ app: row.number, action: "against" }} label={bot.data("applications_app", { app: row.number }).vote_against_label}
              when={bot.data("applications_app", { app: row.number }).can_vote} />
            <Button action={bot.method("applications_review")} args={{ app: row.number, action: "note" }} label="Add a note"
              when={bot.data("applications_app", { app: row.number }).can_note} confirm="The applicant never sees notes. Reviewers and the server's managers do." submit="Add note">
              <Text title>Note for the staff</Text>
              <Field name="note" label="Your note" type="text" multiline max={1000} required />
            </Button>
          </Section>

          <Section title="Outcome" when={bot.data("applications_app", { app: row.number }).decided_line}>
            <Text>{bot.data("applications_app", { app: row.number }).decided_line}</Text>
            <Section title="By" fact when={bot.data("applications_app", { app: row.number }).decided_by}>
              <Text format="user">{bot.data("applications_app", { app: row.number }).decided_by}</Text>
            </Section>
            <Text quote when={bot.data("applications_app", { app: row.number }).reason}>{bot.data("applications_app", { app: row.number }).reason}</Text>
            <Text when={bot.data("applications_app", { app: row.number }).again_line}>{bot.data("applications_app", { app: row.number }).again_line}</Text>
            <Text when={bot.data("applications_app", { app: row.number }).roles_line}>{bot.data("applications_app", { app: row.number }).roles_line}</Text>
            <Text tone="warning" when={bot.data("applications_app", { app: row.number }).problem_line}>{bot.data("applications_app", { app: row.number }).problem_line}</Text>
          </Section>

          <DiscordLink channel={bot.data("applications_app", { app: row.number }).thread_id} label="Open their thread"
            when={bot.data("applications_app", { app: row.number }).thread_id} />
          <DiscordLink channel={bot.data("applications_app", { app: row.number }).review_channel} message={bot.data("applications_app", { app: row.number }).review_message_id}
            label="Open the review card" when={bot.data("applications_app", { app: row.number }).review_message_id} />

          <Section>
            <Section title="Their records" fold>
              <Text size="sm" tone="muted">{bot.data("applications_app", { app: row.number }).records_line}</Text>
              <Text size="sm" tone="muted" when={bot.data("applications_app", { app: row.number }).others_line}>{bot.data("applications_app", { app: row.number }).others_line}</Text>
              <Button action={bot.method("applications_review")} args={{ app: row.number, action: "forget" }} label="Delete their records" tone="danger"
                when={bot.data("applications_app", { app: row.number }).can_forget} confirm="This can't be undone." submit="Delete">
                <Text title>Delete everything about {row.name}?</Text>
                <Text>{bot.data("applications_app", { app: row.number }).forget_line}</Text>
              </Button>
            </Section>
          </Section>
          <Text tone="muted" when={bot.data("applications_app", { app: row.number }).missing_line}>{bot.data("applications_app", { app: row.number }).missing_line}</Text>

          <Button action={bot.method("applications_decide")} args={{ app: row.number, action: "accept" }} label="Accept"
            when={bot.data("applications_app", { app: row.number }).can_accept} confirm="They're told in their thread." submit="Accept">
            <Text title>Accept {row.name}?</Text>
            <Text>{bot.data("applications_app", { app: row.number }).accept_line}</Text>
            <Text tone="warning" when={bot.data("applications_app", { app: row.number }).accept_role_line}>{bot.data("applications_app", { app: row.number }).accept_role_line}</Text>
            <Field name="message" label="A message for them" type="text" multiline max={1000} hint="Optional. They see it with the news. Leave it empty for the usual words." />
          </Button>
          <Button action={bot.method("applications_decide")} args={{ app: row.number, action: "deny" }} label="Deny" tone="danger"
            when={bot.data("applications_app", { app: row.number }).can_deny} confirm="They're told in their thread." submit="Deny">
            <Text title>Deny {row.name}?</Text>
            <Text>{bot.data("applications_app", { app: row.number }).deny_line}</Text>
            <Field name="reason" label="Reason they see" type="text" multiline max={1000} hint="Optional. Be kind and specific." />
            <Field name="again" label="Can they apply again?" type="select" choices={bot.data("applications_app", { app: row.number }).again_choices}
              default={bot.data("applications_app", { app: row.number }).again_default} />
          </Button>
          <Button action={bot.method("applications_decide")} args={{ app: row.number, action: "interview" }} label="Interview"
            when={bot.data("applications_app", { app: row.number }).can_interview} confirm="You're added to their thread to talk." submit="Ask to talk">
            <Text title>Interview {row.name}?</Text>
            <Text>{bot.data("applications_app", { app: row.number }).interview_line}</Text>
            <Field name="message" label="A message for them" type="text" multiline max={1000} hint="Optional. It goes under the bot's words in their thread." />
          </Button>
          <Button action={bot.method("applications_review")} args={{ app: row.number, action: "join" }} label="Join their thread"
            when={bot.data("applications_app", { app: row.number }).can_join} />
          <Button action={bot.method("applications_decide")} args={{ app: row.number, action: "reopen" }} label="Reopen"
            when={bot.data("applications_app", { app: row.number }).can_reopen} confirm="It waits for a decision again." submit="Reopen">
            <Text title>Reopen this application?</Text>
            <Text>{bot.data("applications_app", { app: row.number }).reopen_line}</Text>
          </Button>
          <Button action={bot.method("applications_decide")} args={{ app: row.number, action: "roles" }} label={bot.data("applications_app", { app: row.number }).roles_label}
            when={bot.data("applications_app", { app: row.number }).can_roles} />
        </Section>
      )}
    </Window>

    <Window id="position" title="Position">
      {(row) => (
        <Section>
          <Text title>{row.title}</Text>

          <Section title="What it says">
            <Text size="sm" tone="muted" when={bot.data("applications_setup", { position: row.id }).position.origin_line}>{bot.data("applications_setup", { position: row.id }).position.origin_line}</Text>
            <Form action={bot.method("applications_position")} args={{ action: "words", position: row.id }} submit="Save">
              <Field name="name" label="Name" type="text" max={40} required default={bot.data("applications_setup", { position: row.id }).position.name} />
              <Field name="applications_emoji" label="Emoji" type="emoji" default={bot.data("applications_setup", { position: row.id }).position.emoji} />
              <Field name="description" label="What it's about" type="text" multiline max={200} default={bot.data("applications_setup", { position: row.id }).position.description} />
              <Field name="criteria" label="What staff look for" type="text" multiline max={500} hint="The AI notes judge answers against this."
                default={bot.data("applications_setup", { position: row.id }).position.criteria} />
            </Form>
          </Section>

          <Section title="Roles and reviewers">
            <Form action={bot.method("applications_position")} args={{ action: "rules", position: row.id }} submit="Save">
              <Field name="applications_gives" label="Roles it gives" type="role" multiple max={3} default={bot.data("applications_setup", { position: row.id }).position.gives} />
              <Field name="applications_takes" label="Roles it takes away on accept" type="role" multiple max={3} default={bot.data("applications_setup", { position: row.id }).position.takes} />
              <Field name="applications_needs" label="Needs one of these roles to apply" type="role" multiple max={5} default={bot.data("applications_setup", { position: row.id }).position.needs} />
              <Field name="minAccount" label="Account at least" type="select" default={bot.data("applications_setup", { position: row.id }).position.min_account}
                choices={[{ label: "Any age", value: 0 }, { label: "7 days", value: 7 }, { label: "30 days", value: 30 }, { label: "90 days", value: 90 }, { label: "1 year", value: 365 }]} />
              <Field name="minMember" label="In the server at least" type="select" default={bot.data("applications_setup", { position: row.id }).position.min_member}
                choices={[{ label: "Any time", value: 0 }, { label: "1 day", value: 1 }, { label: "7 days", value: 7 }, { label: "30 days", value: 30 }, { label: "90 days", value: 90 }]} />
              <Field name="applications_reviewers" label="Reviewers instead of the usual ones" type="role" multiple max={5}
                default={bot.data("applications_setup", { position: row.id }).position.reviewers} hint="Empty means the Reviewer roles on the Settings tab." />
              <Field name="applications_reviewIn" label="Review in this channel instead" type="channel" channelTypes={["text"]}
                default={bot.data("applications_setup", { position: row.id }).position.review_in} hint="Empty means the review channel on the Settings tab." />
            </Form>
          </Section>

          <Section title="Questions">
            <Text size="sm" tone="muted">Changes reach new applications only. To move a question, drag the dots at its left.</Text>
            <Button action={bot.method("applications_position")} args={{ action: "q-add", position: row.id }} label="Add a question"
              disabled={bot.data("applications_setup", { position: row.id }).position.questions_full} confirm="New applications ask it." submit="Add it">
              <Text title>New question</Text>
              <Field name="text" label="Question" type="text" multiline max={200} required />
              <Field name="kind" label="Kind of answer" type="select" default="long"
                choices={[{ label: "Long answer", value: "long" }, { label: "Short answer", value: "short" }, { label: "Pick one", value: "one" },
                  { label: "Pick several", value: "many" }, { label: "Yes or no", value: "yesno" }, { label: "Picture or file", value: "file" }]} />
              <Field name="applications_choices" label="Choices" type="text" multiple max={25} hint="2 to 25 choices." showIf={{ key: "kind", equals: ["one", "many"] }} />
              <Field name="help" label="A hint under it" type="text" max={100} hint="Optional." />
              <Field name="good" label="What a good answer says" type="text" multiline max={300} hint="Optional. Only reviewers and the AI notes use it." />
            </Button>
            <List of={bot.data("applications_setup", { position: row.id }).questions} reorder={bot.method("applications_reorder")} reorderArgs={{ position: row.id }}
              empty="No questions yet. Add one above.">
              {(question) => (
                <Section>
                  <Text>{question.text}</Text>
                  <Text size="sm" tone="muted">{question.kind_line}</Text>
                  <Text size="sm" tone="muted" when={question.choices_line}>{question.choices_line}</Text>
                  <Text size="sm" tone="muted" when={question.help}>Members see the hint “{question.help}”</Text>
                  <Text size="sm" tone="muted" when={question.good}>Reviewers look for “{question.good}”</Text>
                  <Button action={bot.method("applications_position")} args={{ action: "q-edit", position: question.position, question: question.id }} label="Change"
                    confirm="New applications ask it this way." submit="Save">
                    <Text title>Change question</Text>
                    <Field name="text" label="Question" type="text" multiline max={200} required default={question.text} />
                    <Field name="kind" label="Kind of answer" type="select" default={question.kind}
                      choices={[{ label: "Long answer", value: "long" }, { label: "Short answer", value: "short" }, { label: "Pick one", value: "one" },
                        { label: "Pick several", value: "many" }, { label: "Yes or no", value: "yesno" }, { label: "Picture or file", value: "file" }]} />
                    <Field name="applications_choices" label="Choices" type="text" multiple max={25} default={question.choices} hint="2 to 25 choices." showIf={{ key: "kind", equals: ["one", "many"] }} />
                    <Field name="help" label="A hint under it" type="text" max={100} default={question.help} hint="Optional." />
                    <Field name="good" label="What a good answer says" type="text" multiline max={300} default={question.good} hint="Optional. Only reviewers and the AI notes use it." />
                  </Button>
                  <Button action={bot.method("applications_position")} args={{ action: "q-remove", position: question.position, question: question.id }} label="Remove" tone="danger"
                    confirm="Applications already sent keep it." submit="Remove">
                    <Text title>Remove this question?</Text>
                    <Text>{question.text}</Text>
                  </Button>
                  <Switch label="Required" value={question.required} action={bot.method("applications_position")}
                    args={{ action: "q-required", position: question.position, question: question.id }} />
                </Section>
              )}
            </List>
          </Section>

          <Button action={bot.method("applications_position")} args={{ action: "undo", position: row.id }} label={bot.data("applications_setup", { position: row.id }).position.undo_label}
            when={bot.data("applications_setup", { position: row.id }).position.own} confirm="Its roles, who can apply and its reviewers stay." submit="Use the bot's version">
            <Text title>Use the bot's version of {row.name}?</Text>
            <Text>{bot.data("applications_setup", { position: row.id }).position.undo_line}</Text>
          </Button>
          <Button action={bot.method("applications_position")} args={{ action: "remove", position: row.id }} label="Remove position" tone="danger"
            confirm="It leaves the panel. Applications already sent stay in History." submit="Remove">
            <Text title>Remove {row.name}?</Text>
            <Text when={bot.data("applications_setup", { position: row.id }).position.remove_line}>{bot.data("applications_setup", { position: row.id }).position.remove_line}</Text>
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
