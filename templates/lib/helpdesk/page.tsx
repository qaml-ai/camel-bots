import { Page, Section, Text, Stat, Progress, Tabs, Tab, List, Table, Chart, Form, Field, FieldList, Switch, Button, Person, Tag, DiscordLink, Window, bot } from "@camel/ui";

export default (
  <Page title="Help desk" access="guildAdmin" refresh="live">
    <Text tone="muted">Your staff can keep using the help requests cards and commands in Discord.</Text>
    <Section columns={4}>
      <Stat label="Waiting for staff" value={bot.data("helpdesk_overview").waiting} format="number" />
      <Stat label="Couldn't answer" value={bot.data("helpdesk_overview").unanswered} format="number" hint={bot.data("helpdesk_overview").unanswered_hint} />
      <Stat label="Answered this week" value={bot.data("helpdesk_overview").answered} format="number" hint={bot.data("helpdesk_overview").asked_hint} />
      <Stat label="Said it helped" value={bot.data("helpdesk_overview").helped} format="number" hint={bot.data("helpdesk_overview").helped_hint} />
    </Section>
    <Progress label="AI answers today" value={bot.data("helpdesk_overview").written} max={bot.data("helpdesk_overview").daily_answers}
      hint={bot.data("helpdesk_overview").written_hint} tone={bot.data("helpdesk_overview").written_tone} when={bot.data("helpdesk_overview").daily_answers} />
    <Text tone="muted" when={bot.data("helpdesk_overview").written_off_line}>{bot.data("helpdesk_overview").written_off_line}</Text>

    <Section tone="danger" when={bot.data("helpdesk_overview").down_line}>
      <Text>{bot.data("helpdesk_overview").down_line}</Text>
      <Text size="sm" when={bot.data("helpdesk_overview").problems_line}>{bot.data("helpdesk_overview").problems_line}</Text>
      <Text size="sm" format="channel" when={bot.data("helpdesk_overview").problem_channel}>{bot.data("helpdesk_overview").problem_channel}</Text>
      <Button action={bot.method("helpdesk_settings")} args={{ action: "recheck" }} label="Check again" />
    </Section>
    <Section tone="warning" when={bot.data("helpdesk_overview").setup_line}>
      <Text>{bot.data("helpdesk_overview").setup_line}</Text>
      <Text format="markdown">{bot.data("helpdesk_overview").setup_steps}</Text>
    </Section>

    <Tabs>
      <Tab title="Waiting" count={bot.data("helpdesk_overview").waiting}>
        <Text tone="muted">Oldest first. I'll take it tells the other staff you're on it.</Text>
        <Text tone="muted" when={bot.data("helpdesk_overview").tickets_line}>{bot.data("helpdesk_overview").tickets_line}</Text>
        <List of={bot.data("helpdesk_questions", { view: "waiting" }).rows} paged limit={10} opens="question" search="Search the requests"
          empty="Nobody is waiting. When someone presses Ask the staff, they show up here.">
          {(row) => (
            <Section>
              <Person name={row.name} time={row.at} />
              <Tag text="Check on them" tone="warning" when={row.checked} />
              <Text quote when={row.text}>{row.text}</Text>
              <Text quote spoiler when={row.spoiler_text}>{row.spoiler_text}</Text>
              <Text unless={row.said}>{row.where_line}</Text>
              <Text size="sm" tone="muted" format="channel" when={row.channel_id}>{row.channel_id}</Text>
              <Text size="sm" tone="muted" unless={row.channel_id}>{row.where_line}</Text>
              <DiscordLink channel={row.channel_id} message={row.message_id} label="Go to the question" when={row.message_id} />
              <Text size="sm" tone="muted" when={row.stands_line}>{row.stands_line}</Text>
              <Text size="sm" tone="muted" format="user" when={row.checked}>Marked by {row.checked_by}.</Text>
              <Button action={bot.method("helpdesk_question")} args={{ action: "take", question: row.id }} label="I'll take it" when={row.can_take} />
              <Button action={bot.method("helpdesk_question")} args={{ action: "answer", question: row.id }} label="Answer" when={row.can_answer}
                confirm="I'll post it where they asked, and mention them." submit="Post the answer">
                <Text title>Answer their question</Text>
                <Text when={row.text}>“{row.text}”</Text>
                <Text spoiler when={row.spoiler_text}>“{row.spoiler_text}”</Text>
                <Text unless={row.said}>{row.where_line}</Text>
                <Person name={row.name} time={row.at} />
                <Field name="answer" label="Your answer" type="text" multiline max={1500} required />
                <Field name="save" label="Save it as a note for everyone" type="boolean" default={false}
                  hint="Everyone can get a note's answer, so leave out anything private." />
                <Field name="title" label="Note title" type="text" max={100} showIf={{ key: "save", equals: true }} required
                  hint="What the note answers, in a few words." />
              </Button>
              <Button action={bot.method("helpdesk_question")} args={{ action: "done", question: row.id }} label="Done" when={row.can_done} />
              <Button action={bot.method("helpdesk_question")} args={{ action: "uncheck", question: row.id }} label="Clear the mark" when={row.can_uncheck} />
            </Section>
          )}
        </List>
        <Switch label="Ping me for new help requests" value={bot.data("helpdesk_overview").ping_on} action={bot.method("helpdesk_question")}
          args={{ action: "ping" }} hint="I'll mention you on each new request in the help requests channel." />
      </Tab>

      <Tab title="Couldn't answer" count={bot.data("helpdesk_overview").unanswered}>
        <Text tone="muted">Questions I couldn't answer in the last 30 days, one row for each wording, newest first. Teach me the answer, and I'll use it from now on.</Text>
        <List of={bot.data("helpdesk_questions", { view: "unanswered" }).rows} paged limit={10} opens="question" search="Search the questions"
          empty="Nothing to teach me. When I can't answer a question, it shows up here.">
          {(row) => (
            <Section>
              <Person name={row.name} time={row.at} />
              <Tag text={row.tag} tone={row.tone} />
              <Text quote when={row.text}>{row.text}</Text>
              <Text quote spoiler when={row.spoiler_text}>{row.spoiler_text}</Text>
              <Text unless={row.said}>{row.where_line}</Text>
              <Text size="sm" tone="muted" format="channel" when={row.channel_id}>{row.channel_id}</Text>
              <Text size="sm" tone="muted" unless={row.channel_id}>{row.where_line}</Text>
              <Text size="sm" tone="muted" when={row.times_line}>{row.times_line}</Text>
              <Button action={bot.method("helpdesk_question")} args={{ action: "teach", question: row.id }} label="Teach me the answer" when={row.can_teach}
                confirm="Write the answer they needed." submit="Save the answer">
                <Text title>Teach me the answer</Text>
                <Text when={row.text}>“{row.text}”</Text>
                <Text spoiler when={row.spoiler_text}>“{row.spoiler_text}”</Text>
                <Text unless={row.said}>{row.where_line}</Text>
                <Text when={row.teach_line}>{row.teach_line}</Text>
                <Text when={row.tell_why}>{row.tell_why}</Text>
                <Field name="answer" label="The answer" type="text" multiline max={1500} required />
                <Field name="save" label="Save it as a note for everyone" type="boolean" default={row.save_default}
                  hint="Everyone can get a note's answer, so leave out anything private." />
                <Field name="title" label="Note title" type="text" max={100} showIf={{ key: "save", equals: true }} required
                  hint="What the note answers, in a few words." />
                <Field name="tell" label="Tell the person who asked" type="boolean" default={true} when={row.tell_ok}
                  hint="I'll mention them where they asked, and nobody else." />
              </Button>
              <Button action={bot.method("helpdesk_question")} args={{ action: "dismiss", question: row.id }} label="Dismiss" when={row.can_dismiss}
                confirm="It leaves the list, and nobody is told." submit="Dismiss">
                <Text title>Dismiss this question?</Text>
                <Text when={row.dismiss_line}>{row.dismiss_line}</Text>
              </Button>
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Notes">
        <Section columns={3}>
          <Stat label="Notes" value={bot.data("helpdesk_overview").notes} format="number" unit={bot.data("helpdesk_overview").notes_unit} />
          <Stat label="Used this week" value={bot.data("helpdesk_overview").used_week} format="number" unit={bot.data("helpdesk_overview").used_unit} />
          <Stat label="Rated down" value={bot.data("helpdesk_overview").flagged} format="number" hint="At least 3 more Didn't help than Helped" />
        </Section>
        <Section title="Add notes" fold>
          <Form action={bot.method("helpdesk_add")} submit="Save notes">
            <FieldList name="helpdesk_new" label="Notes" add="Add another note" min={1} max={10}
              hint="Everyone can get these answers, so leave out anything private.">
              <Field name="title" label="Question or topic" type="text" max={100} required />
              <Field name="body" label="Answer" type="text" multiline max={1500} required />
              <Field name="helpdesk_also" label="Other ways people ask" type="text" multiple max={25} />
            </FieldList>
          </Form>
        </Section>
        <Section title="From channels" fold>
          <Text tone="muted">Import a channel like #rules or #faq, and its notes change when its messages do.</Text>
          <Button action={bot.method("helpdesk_settings")} args={{ action: "import" }} label="Import a channel"
            confirm="I read its newest messages, and make notes from the ones by you, the staff and bots." submit="Import">
            <Text title>Import a channel</Text>
            <Text>Everyone can get the answers I make, so pick a channel anyone may read.</Text>
            <Field name="helpdesk_channel" label="Channel" type="channel" channelTypes={["text", "announcement"]} required />
          </Button>
          <List of={bot.data("helpdesk_overview").synced} empty="No channels imported yet. Press Import a channel to add one.">
            {(row) => (
              <Section>
                <Text format="channel">{row.channel_id}</Text>
                <Text size="sm" tone="muted">{row.notes_line}</Text>
                <Button action={bot.method("helpdesk_settings")} args={{ action: "reread", synced: row.channel_id }} label="Import again" />
                <Button action={bot.method("helpdesk_settings")} args={{ action: "unsync", synced: row.channel_id }} label="Stop following"
                  confirm="Its notes stay, but stop changing when the channel does." submit="Stop following">
                  <Text title>Stop following this channel?</Text>
                </Button>
              </Section>
            )}
          </List>
          <Text format="markdown">{bot.data("helpdesk_overview").files_line}</Text>
        </Section>
        <Table of={bot.data("helpdesk_notes").rows} paged limit={10} opens="note" search="Search the notes"
          filters={[
            { name: "source", label: "From", choices: [
              { label: "Everywhere", value: "all" }, { label: "Added by staff", value: "staff" }, { label: "Channels", value: "import" },
              { label: "Files", value: "file" }, { label: "Setup", value: "setup" }, { label: "Tickets", value: "tickets" }] },
            { name: "show", label: "Show", choices: [
              { label: "Every note", value: "all" }, { label: "Rated down", value: "flagged" }, { label: "Never used", value: "unused" }] },
            { name: "order", label: "Order", choices: [
              { label: "Most used", value: "used" }, { label: "Newest", value: "newest" }, { label: "A to Z", value: "title" }] },
          ]}
          columns={[
            { key: "title", label: "Note" },
            { key: "flag", label: "Needs a look", tag: "flag_tone" },
            { key: "tag", label: "From" },
            { key: "uses", label: "Used", format: "number" },
            { key: "helpful", label: "Helped", format: "number" },
            { key: "unhelpful", label: "Didn't help", format: "number" },
          ]}
          empty="No notes here. Add one above, or import a channel." />
      </Tab>

      <Tab title="Questions">
        <Text tone="muted">Questions from the last 30 days, newest first, and how each went. A private question shows here only when I couldn't answer it or it went to the staff.</Text>
        <Chart of={bot.data("helpdesk_overview").days} kind="bar" stacked x="label" y={["handed", "quoted", "written", "unknown"]}
          names={{ written: "AI answers", quoted: "Note word for word", handed: "Passed to staff", unknown: "Couldn't answer" }} label="Questions each day"
          when={bot.data("helpdesk_overview").days_any} />
        <List of={bot.data("helpdesk_questions", { view: "all" }).rows} paged limit={10} opens="question" search="Search by words, name or user ID"
          filters={[
            { name: "what", label: "What happened", choices: [
              { label: "Everything", value: "all" }, { label: "AI answered", value: "answered" }, { label: "Note word for word", value: "quoted" },
              { label: "Couldn't answer", value: "unknown" }, { label: "Passed to staff", value: "handed" }, { label: "Answer deleted", value: "removed" }] },
            { name: "rating", label: "Rating", choices: [
              { label: "Any", value: "all" }, { label: "Helped", value: "helped" }, { label: "Didn't help", value: "unhelped" }, { label: "Not rated", value: "none" }] },
          ]}
          empty="No questions here. When members ask me something, it shows up here.">
          {(row) => (
            <Section>
              <Person name={row.name} time={row.at} />
              <Tag text={row.tag} tone={row.tone} unless={row.checked} />
              <Tag text="Check on them" tone="warning" when={row.checked} />
              <Tag text={row.rating_tag} tone={row.rating_tone} when={row.rating_tag} />
              <Text quote when={row.text}>{row.text}</Text>
              <Text quote spoiler when={row.spoiler_text}>{row.spoiler_text}</Text>
              <Text unless={row.said}>{row.where_line}</Text>
              <Text size="sm" tone="muted" format="channel" when={row.channel_id}>{row.channel_id}</Text>
              <Text size="sm" tone="muted" unless={row.channel_id}>{row.where_line}</Text>
              <Text size="sm" tone="muted" format="user" when={row.checked}>Marked by {row.checked_by}.</Text>
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Settings">
        <Section title="Where I answer" when={bot.data("helpdesk_overview").show_help_channels}>
          <Form action={bot.method("helpdesk_settings")} args={{ action: "save", part: "where" }} submit="Save">
            <Field name="helpdesk_helpChannels" label="Help channels" type="channel" multiple max={10} channelTypes={["text", "announcement"]}
              default={bot.data("helpdesk_overview").settings.helpChannels}
              hint="I answer questions asked here when my notes cover them. Run /camel add in each one so I can hear it." />
            <Field name="answerAddressed" label="Answer when mentioned" type="boolean" default={bot.data("helpdesk_overview").settings.answerAddressed}
              hint="Outside help channels, I answer people who mention me, say my name or reply to me." />
            <Field name="whenUnknown" label="When I don't know, in help channels" type="select" default={bot.data("helpdesk_overview").settings.whenUnknown}
              choices={[{ label: "Stay quiet, and save it for the staff", value: "quiet" }, { label: "Say so, and offer the staff", value: "say" }]} />
          </Form>
        </Section>
        <Section title="Where I answer" when={!bot.data("helpdesk_overview").show_help_channels}>
          <Form action={bot.method("helpdesk_settings")} args={{ action: "save", part: "where" }} submit="Save">
            <Field name="answerAddressed" label="Answer when mentioned" type="boolean" default={bot.data("helpdesk_overview").settings.answerAddressed}
              hint="I answer people who mention me, say my name or reply to me." />
          </Form>
        </Section>
        <Section title="How I answer">
          <Form action={bot.method("helpdesk_settings")} args={{ action: "save", part: "how" }} submit="Save">
            <Field name="topic" label="What this server is about" type="text" max={200} default={bot.data("helpdesk_overview").settings.topic}
              hint='One line, like "A Minecraft survival server." It helps me tell on-topic questions from the rest.' />
            <Field name="confidence" label="How sure before answering" type="select" default={bot.data("helpdesk_overview").settings.confidence}
              choices={[{ label: "Answer only when the notes clearly cover it", value: "careful" }, { label: "Answer when the notes most likely cover it", value: "balanced" },
                { label: "Answer when the notes may cover it", value: "eager" }]} />
            <Field name="dailyAnswers" label="AI answers a day" type="number" min={0} max={2000} required default={bot.data("helpdesk_overview").settings.dailyAnswers}
              hint="After this many, I reply with the closest note, word for word, which costs nothing." />
            <Field name="perPerson" label="Questions a person a day" type="number" min={1} max={100} required default={bot.data("helpdesk_overview").settings.perPerson}
              hint="How many of one person's questions I answer each day." />
          </Form>
        </Section>
        <Section title="Help requests" when={bot.data("helpdesk_overview").show_ping_role}>
          <Form action={bot.method("helpdesk_settings")} args={{ action: "save", part: "requests" }} submit="Save">
            <Field name="helpdesk_staffChannel" label="Help requests channel" type="channel" channelTypes={["text"]} default={bot.data("helpdesk_overview").settings.staffChannel}
              hint="Where Ask the staff, questions I couldn't answer and the weekly summary go. Keep it staff-only. Anyone who can see it can read the questions." />
            <Field name="helpdesk_pingRole" label="Ping a role" type="role" default={bot.data("helpdesk_overview").settings.pingRole}
              hint="Help requests and questions I couldn't answer mention this role." />
            <Field name="unknownToStaff" label="Tell staff about questions I couldn't answer" type="select" default={bot.data("helpdesk_overview").settings.unknownToStaff}
              choices={[{ label: "Each one, as it comes", value: "each" }, { label: "Once a week", value: "weekly" }, { label: "Never", value: "never" }]} />
          </Form>
        </Section>
        <Section title="Help requests" when={!bot.data("helpdesk_overview").show_ping_role}>
          <Form action={bot.method("helpdesk_settings")} args={{ action: "save", part: "requests" }} submit="Save">
            <Field name="helpdesk_staffChannel" label="Help requests channel" type="channel" channelTypes={["text"]} default={bot.data("helpdesk_overview").settings.staffChannel}
              hint="Where Ask the staff, questions I couldn't answer and the weekly summary go. Keep it staff-only. Anyone who can see it can read the questions." />
            <Field name="unknownToStaff" label="Tell staff about questions I couldn't answer" type="select" default={bot.data("helpdesk_overview").settings.unknownToStaff}
              choices={[{ label: "Each one, as it comes", value: "each" }, { label: "Once a week", value: "weekly" }, { label: "Never", value: "never" }]} />
          </Form>
        </Section>
        <Section title="Staff and time zone">
          <Form action={bot.method("helpdesk_settings")} args={{ action: "save", part: "staff" }} submit="Save">
            <Field name="helpdesk_staffRoles" label="Staff roles" type="role" multiple max={25} default={bot.data("helpdesk_overview").settings.staffRoles}
              hint="Who may press the buttons in the help requests channel. The owner and anyone with Manage Server always may. Other parts of the bot use these roles too." />
            <Field name="timezone" label="Time zone" type="text" max={64} default={bot.data("helpdesk_overview").settings.timezone}
              hint="The weekly summary goes out on Mondays at 10:00 here. Write a city or a zone, like Europe/London. Other parts of the bot use it too." />
          </Form>
        </Section>
      </Tab>
    </Tabs>

    <Window id="question" title="Question">
      {(row) => (
        <Section>
          <Person name={row.name} time={row.at} />
          <Tag text="Check on them" tone="warning" when={row.checked} />
          <Text size="sm" tone="muted" when={row.can_uncheck}>Marked by {row.checked_by}.</Text>
          <Text quote when={row.text}>{row.text}</Text>
          <Text quote spoiler when={row.spoiler_text}>{row.spoiler_text}</Text>
          <Text unless={row.said}>{row.where_line}</Text>
          <Section columns={1} when={row.said}>
            <Section title="I said" fact>
              <Text format="markdown">{row.said}</Text>
            </Section>
          </Section>
          <Section title="From the notes" fact when={row.sources_line}>
            <Text>{row.sources_line}</Text>
          </Section>
          <Section title="Where" fact when={row.channel_id}>
            <Text format="channel">{row.channel_id}</Text>
          </Section>
          <Section title="Where" fact unless={row.channel_id}>
            <Text>{row.where_line}</Text>
          </Section>
          <DiscordLink channel={row.channel_id} message={row.message_id} label="Go to the question" when={row.message_id} />
          <Section title="Where it stands" fact when={row.stands_line}>
            <Text>{row.stands_line}</Text>
          </Section>
          <Section columns={1}>
            <Section title="What the staff said" fact when={row.staff_answer}>
              <Text format="markdown">{row.staff_answer}</Text>
            </Section>
          </Section>
          <Text size="sm" tone="muted" when={row.times_line}>{row.times_line}</Text>
          <Text tone="muted" when={row.missing_line}>{row.missing_line}</Text>
          <Button action={bot.method("helpdesk_question")} args={{ action: "check", question: row.id }} label="Check on them" when={row.can_check} />
          <Text size="sm" tone="muted" when={row.can_check}>Puts it in Waiting with a tag until someone on staff answers it. It pings nobody, so if it's urgent, reach out to them yourself.</Text>
          <Button action={bot.method("helpdesk_question")} args={{ action: "take", question: row.id }} label="I'll take it" when={row.can_take} />
          <Button action={bot.method("helpdesk_question")} args={{ action: "answer", question: row.id }} label="Answer" when={row.can_answer}
            confirm="I'll post it where they asked, and mention them." submit="Post the answer">
            <Text title>Answer their question</Text>
            <Text when={row.text}>“{row.text}”</Text>
            <Text spoiler when={row.spoiler_text}>“{row.spoiler_text}”</Text>
            <Text unless={row.said}>{row.where_line}</Text>
            <Person name={row.name} time={row.at} />
            <Field name="answer" label="Your answer" type="text" multiline max={1500} required />
            <Field name="save" label="Save it as a note for everyone" type="boolean" default={false}
              hint="Everyone can get a note's answer, so leave out anything private." />
            <Field name="title" label="Note title" type="text" max={100} showIf={{ key: "save", equals: true }} required
              hint="What the note answers, in a few words." />
          </Button>
          <Button action={bot.method("helpdesk_question")} args={{ action: "done", question: row.id }} label="Done" when={row.can_done} />
          <Button action={bot.method("helpdesk_question")} args={{ action: "uncheck", question: row.id }} label="Clear the mark" when={row.can_uncheck} />
          <Button action={bot.method("helpdesk_question")} args={{ action: "teach", question: row.id }} label="Teach me the answer" when={row.can_teach}
            confirm="Write the answer they needed." submit="Save the answer">
            <Text title>Teach me the answer</Text>
            <Text when={row.text}>“{row.text}”</Text>
            <Text spoiler when={row.spoiler_text}>“{row.spoiler_text}”</Text>
            <Text unless={row.said}>{row.where_line}</Text>
            <Text when={row.teach_line}>{row.teach_line}</Text>
            <Text when={row.tell_why}>{row.tell_why}</Text>
            <Field name="answer" label="The answer" type="text" multiline max={1500} required />
            <Field name="save" label="Save it as a note for everyone" type="boolean" default={row.save_default}
              hint="Everyone can get a note's answer, so leave out anything private." />
            <Field name="title" label="Note title" type="text" max={100} showIf={{ key: "save", equals: true }} required
              hint="What the note answers, in a few words." />
            <Field name="tell" label="Tell the person who asked" type="boolean" default={true} when={row.tell_ok}
              hint="I'll mention them where they asked, and nobody else." />
          </Button>
          <Button action={bot.method("helpdesk_question")} args={{ action: "dismiss", question: row.id }} label="Dismiss" when={row.can_dismiss}
            confirm="It leaves the list, and nobody is told." submit="Dismiss">
            <Text title>Dismiss this question?</Text>
            <Text when={row.dismiss_line}>{row.dismiss_line}</Text>
          </Button>
        </Section>
      )}
    </Window>

    <Window id="note" title="Note">
      {(row) => (
        <Section>
          <Text title>{row.title}</Text>
          <Section tone="warning" when={row.flag}>
            <Text>Members said this note didn't help more often than it helped. Check that it's still right, then press Edit note.</Text>
          </Section>
          <Text format="markdown">{row.body}</Text>
          <Section columns={1}>
            <Section title="Other ways people ask" fact when={row.also_line}>
              <Text>{row.also_line}</Text>
            </Section>
          </Section>
          <Section title="Where it came from" fact>
            <Text>{row.source_line}</Text>
          </Section>
          <Section title="Channel" fact when={row.source_channel}>
            <Text format="channel">{row.source_channel}</Text>
          </Section>
          <DiscordLink channel={row.source_channel} message={row.source_message} label="Go to the message" when={row.source_message} />
          <Section columns={1}>
            <Section title="Used" fact>
              <Text>{row.uses_line}</Text>
            </Section>
          </Section>
          <Section title="Questions it didn't help with" when={row.unhelpful}>
            <List of={bot.data("helpdesk_questions", { view: "rated", note: row.id }).rows}
              empty="None in the last 30 days, and I don't keep older questions.">
              {(row) => (
                <Section>
                  <Person name={row.name} time={row.at} />
                  <Text quote when={row.text}>{row.text}</Text>
                  <Text quote spoiler when={row.spoiler_text}>{row.spoiler_text}</Text>
                  <Text unless={row.said}>{row.where_line}</Text>
                  <Text size="sm" tone="muted" format="channel" when={row.channel_id}>{row.channel_id}</Text>
                  <Text size="sm" tone="muted" unless={row.channel_id}>{row.where_line}</Text>
                </Section>
              )}
            </List>
          </Section>
          <Button action={bot.method("helpdesk_note")} args={{ action: "edit", note: row.id }} label="Edit note"
            confirm="Members get this answer as you save it." submit="Save note">
            <Text title>Edit this note</Text>
            <Text when={row.detach_line}>{row.detach_line}</Text>
            <Field name="title" label="Question or topic" type="text" max={100} required default={row.title} />
            <Field name="body" label="Answer" type="text" multiline max={1500} required default={row.body}
              hint="Everyone can get this answer, so leave out anything private." />
            <Field name="helpdesk_also" label="Other ways people ask" type="text" multiple max={25} default={row.also_list} />
          </Button>
          <Button action={bot.method("helpdesk_note")} args={{ action: "remove", note: row.id }} label="Remove note" tone="danger"
            confirm="I'll stop answering from it." submit="Remove note">
            <Text title>Remove this note?</Text>
            <Text>{row.remove_line}</Text>
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
