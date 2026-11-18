import { Page, Section, Text, Stat, Progress, Chart, Tabs, Tab, Table, List, Form, Field, Switch, Button, Tag, DiscordLink, Person, Window, bot } from "@camel/ui";

export default (
  <Page title="Trivia" access="member" refresh="off" order={30}>
    <Person name={bot.data("trivia_me").name} avatar={bot.data("trivia_me").avatar} when={bot.data("trivia_me").name} />
    <Section columns={3}>
      <Stat label="Your points this week" value={bot.data("trivia_me").week_points} format="number" icon="trophy" />
      <Stat label="Your place this week" value={bot.data("trivia_me").week_place} hint={bot.data("trivia_me").week_place_hint} icon="medal" />
      <Stat label="Daily streak" value={bot.data("trivia_me").daily_streak} format="number" unit={bot.data("trivia_me").streak_unit} icon="flame" />
    </Section>

    <Tabs>
      <Tab title="Leaderboard">
        <Table of={bot.data("trivia_board", { view: "board" }).rows} paged limit={10} search="Search by name" opens="player"
          filters={[{ name: "when", label: "Show", choices: [
            { label: "This week", value: "week" }, { label: "This month", value: "month" },
            { label: "All time", value: "all" }, { label: "Last week", value: "last" }] }]}
          columns={[
            { key: "place", label: "Place", format: "number" },
            { key: "row_name", label: "Player", avatar: "avatar" },
            { key: "points", label: "Points", format: "number", align: "end" },
          ]}
          empty="No one to show. Players show up here once they score." />
        <Button action={bot.method("trivia_points")} label="Change someone's points"
          confirm="Their all-time, this week's and this month's points change together." submit="Change points">
          <Text title>Change someone's points</Text>
          <Field name="trivia_member" label="Member" type="member" required />
          <Field name="what" label="What to do" type="select" default="give"
            choices={[{ label: "Give points", value: "give" }, { label: "Take points", value: "take" }, { label: "Reset their points and streaks", value: "reset" }]} />
          <Field name="amount" label="How many points" type="number" min={1} max={100000} required
            showIf={{ key: "what", equals: ["give", "take"] }} />
        </Button>
        <Section title="How points work" fold>
          <Text>{bot.data("trivia_me").points_line}</Text>
        </Section>
      </Tab>

      <Tab title="You">
        <Text tone="muted" format="markdown" when={bot.data("trivia_me").me_line}>{bot.data("trivia_me").me_line}</Text>
        <Section title="Question of the day" icon="calendar">
          <Text>{bot.data("trivia_me").today_line}</Text>
          <DiscordLink channel={bot.data("trivia_me").today_channel_id} message={bot.data("trivia_me").today_message_id}
            label="Go to the question" when={bot.data("trivia_me").today_channel_id} />
          <Section title="Closes" fact when={bot.data("trivia_me").today_closes_at}>
            <Text format="relative">{bot.data("trivia_me").today_closes_at}</Text>
          </Section>
          <Section title="Next question" fact when={bot.data("trivia_me").next_at}>
            <Text format="relative">{bot.data("trivia_me").next_at}</Text>
          </Section>
          <Section title="Best daily streak" fact>
            <Text format="number">{bot.data("trivia_me").daily_best}</Text>
          </Section>
          <Switch label="Mention me when it posts" value={bot.data("trivia_me").notify} action={bot.method("trivia_notify")}
            when={bot.data("trivia_me").daily_on} />
        </Section>
        <Section columns={3}>
          <Stat label="This month" value={bot.data("trivia_me").month_points} format="number" unit="points" />
          <Stat label="All time" value={bot.data("trivia_me").all_points} format="number" unit="points" hint={bot.data("trivia_me").all_place_line} />
          <Stat label="Right answers" value={bot.data("trivia_me").right} format="number" hint={bot.data("trivia_me").right_hint} />
          <Stat label="Best round streak" value={bot.data("trivia_me").best_streak} format="number" />
          <Stat label="Rounds played" value={bot.data("trivia_me").rounds} format="number" />
          <Stat label="Rounds won" value={bot.data("trivia_me").wins} format="number" />
        </Section>
        <Section title="Your daily answers" fold>
          <List of={bot.data("trivia_me").days} limit={10} empty="You haven't answered a question of the day yet.">
            {(row) => (
              <Section>
                <Text size="sm" tone="muted">{row.day_line}</Text>
                <Tag text={row.tag} tone={row.tone} />
                <Text>{row.question}</Text>
                <Text size="sm" tone="muted" when={row.answer_line}>{row.answer_line}</Text>
              </Section>
            )}
          </List>
        </Section>
      </Tab>

      <Tab title="Rounds">
        <Text tone="muted" format="markdown">{bot.data("trivia_me").rounds_line}</Text>
        <List of={bot.data("trivia_board", { view: "rounds" }).rows} empty={bot.data("trivia_board", { view: "rounds" }).empty_line}>
          {(row) => (
            <Section>
              <Text>{row.title}</Text>
              <Tag text={row.tag} tone={row.tone} />
              <Text size="sm" tone="muted">{row.progress_line}</Text>
              <Text>{row.result_line}</Text>
              <Text size="sm" tone="muted" when={row.started_line}>{row.started_line}</Text>
              <Text size="sm" tone="muted" format="relative" when={row.at}>{row.at}</Text>
              <DiscordLink channel={row.channel_id} label="Go to the channel" />
            </Section>
          )}
        </List>
      </Tab>

      <Tab title="Questions" count={bot.data("trivia_admin").reported}>
        <Section columns={3}>
          <Stat label="Your questions" value={bot.data("trivia_admin").own} format="number" hint={bot.data("trivia_admin").own_hint} icon="circle-help" />
          <Stat label="On hold" value={bot.data("trivia_admin").benched} format="number" icon="hourglass" />
          <Stat label="Reported" value={bot.data("trivia_admin").reported} format="number" icon="flag" />
        </Section>
        <Text tone="muted">{bot.data("trivia_admin").report_line}</Text>
        <Section title="Reported by players">
          <List of={bot.data("trivia_questions", { view: "reported" }).rows} paged limit={10}
            empty="No reported questions. When players report one, it shows here.">
            {(row) => (
              <Section>
                <Text>{row.question}</Text>
                <Tag text={row.tag} tone={row.tone} />
                <Text size="sm" tone="muted" when={row.answer_line}>{row.answer_line}</Text>
                <Text size="sm" tone="muted" when={row.wrong_line}>{row.wrong_line}</Text>
                <Text size="sm" tone="muted">{row.from_line}</Text>
                <Text size="sm" tone="muted">{row.reports_line}</Text>
                <Button action={bot.method("trivia_question")} args={{ what: "keep", key: row.key }} label="Keep question"
                  confirm="Its reports are cleared." submit="Keep">
                  <Text title>Keep this question?</Text>
                  <Text quote>{row.short}</Text>
                  <Text>{row.keep_line}</Text>
                </Button>
                <Button action={bot.method("trivia_question")} args={{ what: "edit", question_id: row.question_id }} label="Edit question"
                  when={row.question_id} confirm="Its reports start again." submit="Save">
                  <Text title>Edit this question</Text>
                  <Field name="question" label="Question" type="text" multiline max={300} default={row.question} required />
                  <Field name="answer" label="Right answer" type="text" max={80} default={row.answer} required />
                  <Field name="trivia_wrong" label="Wrong options" type="text" multiple max={3} default={row.wrong} hint="Three, for buttons. None to ask it typed only." />
                  <Field name="trivia_also" label="Other right answers" type="text" multiple max={10} default={row.also} hint="Used when people type their answers." />
                  <Field name="category" label="Category" type="text" max={40} default={row.category} />
                </Button>
                <Button action={bot.method("trivia_question")} args={{ what: "drop", key: row.key }} label="Remove question" tone="danger"
                  confirm="This can't be undone." submit="Remove">
                  <Text title>Remove this question?</Text>
                  <Text quote>{row.short}</Text>
                  <Text>{row.remove_line}</Text>
                </Button>
              </Section>
            )}
          </List>
        </Section>
        <Section title="Your questions">
          <Text tone="muted">{bot.data("trivia_admin").own_line}</Text>
          <Button action={bot.method("trivia_question")} args={{ what: "add" }} label="Add a question"
            confirm="It plays in this server's rounds from now on." submit="Add">
            <Text title>Add a question</Text>
            <Field name="question" label="Question" type="text" multiline max={300} required />
            <Field name="answer" label="Right answer" type="text" max={80} required />
            <Field name="trivia_wrong" label="Wrong options" type="text" multiple max={3} hint="Three, for buttons. None to ask it typed only." />
            <Field name="trivia_also" label="Other right answers" type="text" multiple max={10} hint="Used when people type their answers." />
            <Field name="category" label="Category" type="text" max={40} hint="Like Server history." />
          </Button>
          <Button action={bot.method("trivia_question")} args={{ what: "import" }} label="Add many at once"
            confirm="Questions you have already are skipped." submit="Add them">
            <Text title>Add many questions</Text>
            <Text>One question a line: the question, the right answer, then three wrong options and a category if you like, split with |. Put other right answers after the answer, with ; between them.</Text>
            <Field name="text" label="Questions" type="text" multiline max={4000} required
              hint="Like this. Which planet is red? | Mars | Venus | Jupiter | Saturn | Space" />
          </Button>
          <List of={bot.data("trivia_questions", { view: "own" }).rows} paged limit={10} search="Search questions"
            filters={[{ name: "show", label: "Show", choices: [
              { label: "All", value: "all" }, { label: "On hold", value: "benched" }, { label: "Typed only", value: "typed" }] }]}
            empty="No questions to show. Add one, or add many at once.">
            {(row) => (
              <Section>
                <Text>{row.question}</Text>
                <Tag text={row.tag} tone={row.tone} when={row.tag} />
                <Text size="sm" tone="muted">{row.answer_line}</Text>
                <Text size="sm" tone="muted">{row.wrong_line}</Text>
                <Text size="sm" tone="muted" when={row.also_line}>{row.also_line}</Text>
                <Text size="sm" tone="muted" when={row.category_line}>{row.category_line}</Text>
                <Button action={bot.method("trivia_question")} args={{ what: "edit", question_id: row.question_id }} label="Edit question"
                  confirm="Its reports start again." submit="Save">
                  <Text title>Edit this question</Text>
                  <Field name="question" label="Question" type="text" multiline max={300} default={row.question} required />
                  <Field name="answer" label="Right answer" type="text" max={80} default={row.answer} required />
                  <Field name="trivia_wrong" label="Wrong options" type="text" multiple max={3} default={row.wrong} hint="Three, for buttons. None to ask it typed only." />
                  <Field name="trivia_also" label="Other right answers" type="text" multiple max={10} default={row.also} hint="Used when people type their answers." />
                  <Field name="category" label="Category" type="text" max={40} default={row.category} />
                </Button>
                <Button action={bot.method("trivia_question")} args={{ what: "remove", question_id: row.question_id }} label="Remove question" tone="danger"
                  confirm="It's deleted for good, with its reports." submit="Remove">
                  <Text title>Remove this question?</Text>
                  <Text quote>{row.short}</Text>
                </Button>
              </Section>
            )}
          </List>
        </Section>
      </Tab>

      <Tab title="Settings">
        <Section title="Rounds" icon="gamepad-2">
          <Form action={bot.method("trivia_settings")} args={{ was: bot.data("trivia_admin").settings }} submit="Save">
            <Field name="answerMode" label="How people answer" type="select" default={bot.data("trivia_admin").settings.answerMode}
              choices={[{ label: "Pick from buttons", value: "buttons" }, { label: "Type the answer (first right answer wins)", value: "typed" }]} />
            <Field name="questions" label="Questions a round" type="number" min={3} max={20} default={bot.data("trivia_admin").settings.questions} required />
            <Field name="trivia_questionTime" label="Time to answer" type="duration" min={10000} max={120000}
              default={bot.data("trivia_admin").settings.questionTime} hint="Typed questions get 10 seconds more." required />
            <Field name="difficulty" label="Difficulty" type="select" default={bot.data("trivia_admin").settings.difficulty}
              choices={[{ label: "A mix, easy ones first", value: "mixed" }, { label: "Easy", value: "easy" }, { label: "Medium", value: "medium" }, { label: "Hard", value: "hard" }]} />
            <Field name="trivia_channels" label="Trivia channels" type="channel" multiple max={25} default={bot.data("trivia_admin").settings.channels}
              hint="Rounds can only start here. Empty means any channel the bot is in." />
          </Form>
        </Section>
        <Section title="AI questions" icon="sparkles">
          <Progress label="AI rounds today" value={bot.data("trivia_admin").ai_today} max={bot.data("trivia_admin").ai_max} />
          <Progress label="Answer checks today" value={bot.data("trivia_admin").checks_today} max={bot.data("trivia_admin").checks_max}
            hint="Typed answers that don't match exactly are checked by AI." />
          <Chart of={bot.data("trivia_admin").ai_days} kind="bar" x="day" y="rounds" names={{ rounds: "AI rounds" }} label="AI rounds, the last 7 days" />
          <Form action={bot.method("trivia_settings")} args={{ was: bot.data("trivia_admin").settings }} submit="Save">
            <Field name="language" label="Language for AI questions" type="text" max={30} default={bot.data("trivia_admin").settings.language}
              hint="AI-written questions and answer checks use it. Built-in questions are in English." required />
            <Field name="aiRounds" label="AI rounds a day" type="number" min={0} max={100} default={bot.data("trivia_admin").settings.aiRounds}
              hint="Rounds on a topic someone names, written by AI. A new daily topic counts as one. 0 turns them off." required />
          </Form>
        </Section>
        <Section title="Question of the day" icon="calendar">
          <Text>{bot.data("trivia_admin").daily_line}</Text>
          <Text size="sm" tone="muted">{bot.data("trivia_admin").zone_line}</Text>
          <Section title="Next question" fact when={bot.data("trivia_admin").next_at}>
            <Text format="relative">{bot.data("trivia_admin").next_at}</Text>
          </Section>
          <Form action={bot.method("trivia_settings")} args={{ was: bot.data("trivia_admin").settings }} submit="Save">
            <Field name="daily" label="Post a question every day" type="boolean" default={bot.data("trivia_admin").daily_on} />
            <Field name="trivia_dailyChannel" label="Channel" type="channel" channelTypes={["text", "announcement"]}
              default={bot.data("trivia_admin").settings.dailyChannel} />
            <Field name="dailyHour" label="Time" type="select" default={bot.data("trivia_admin").settings.dailyHour}
              choices={[
                { label: "00:00", value: "0" }, { label: "01:00", value: "1" }, { label: "02:00", value: "2" }, { label: "03:00", value: "3" },
                { label: "04:00", value: "4" }, { label: "05:00", value: "5" }, { label: "06:00", value: "6" }, { label: "07:00", value: "7" },
                { label: "08:00", value: "8" }, { label: "09:00", value: "9" }, { label: "10:00", value: "10" }, { label: "11:00", value: "11" },
                { label: "12:00", value: "12" }, { label: "13:00", value: "13" }, { label: "14:00", value: "14" }, { label: "15:00", value: "15" },
                { label: "16:00", value: "16" }, { label: "17:00", value: "17" }, { label: "18:00", value: "18" }, { label: "19:00", value: "19" },
                { label: "20:00", value: "20" }, { label: "21:00", value: "21" }, { label: "22:00", value: "22" }, { label: "23:00", value: "23" }]} />
            <Field name="dailySource" label="Questions from" type="select" default={bot.data("trivia_admin").settings.dailySource}
              choices={[{ label: "Built-in questions, all categories", value: "bank" }, { label: "This server's questions, then built-in ones", value: "own" },
                { label: "AI questions on a topic", value: "topic" }]} />
            <Field name="dailyTopic" label="Topic" type="text" max={100} default={bot.data("trivia_admin").settings.dailyTopic} required
              hint="Like Minecraft or 90s cartoons. A new topic is written as one of the day's AI rounds." showIf={{ key: "dailySource", equals: "topic" }} />
          </Form>
          <Switch label="Post last week's top 3 each Monday" value={bot.data("trivia_admin").settings.weekly} action={bot.method("trivia_settings")} name="weekly"
            args={{ was: bot.data("trivia_admin").settings }}
            hint="In the question of the day's channel, at its time." />
        </Section>
        <Section tone="danger">
          <Text>{bot.data("trivia_admin").reset_line}</Text>
          <Button action={bot.method("trivia_points")} args={{ everyone: true }} label="Reset everyone's points" tone="danger" submit="Reset everyone"
            confirm="Everyone goes back to 0 points, this week's and this month's too, and streaks start again. This can't be undone.">
            <Text title>Reset everyone's trivia points?</Text>
            <Text>{bot.data("trivia_admin").reset_line}</Text>
          </Button>
        </Section>
      </Tab>
    </Tabs>

    <Window id="player" title="Player">
      {(row) => (
        <Section>
          <Person name={row.name} avatar={row.avatar} />
          <Section columns={3}>
            <Stat label="This week" value={row.week_points} format="number" unit="points"
              hint={row.week_line} icon="trophy" />
            <Stat label="This month" value={row.month_points} format="number" unit="points"
              hint={row.month_line} icon="calendar" />
            <Stat label="All time" value={row.all_points} format="number" unit="points"
              hint={row.all_line} icon="medal" />
          </Section>
          <Button action={bot.method("trivia_points")} args={{ action: "give", member: row.user_id }} label="Give points"
            confirm="Their all-time, this week's and this month's points go up together." submit="Give points">
            <Text title>Give {row.name} points?</Text>
            <Field name="amount" label="How many points" type="number" min={1} max={100000} required />
          </Button>
          <Button action={bot.method("trivia_points")} args={{ action: "take", member: row.user_id }} label="Take points"
            confirm="Their all-time, this week's and this month's points go down together." submit="Take points">
            <Text title>Take points from {row.name}?</Text>
            <Field name="amount" label="How many points" type="number" min={1} max={100000} required />
          </Button>
          <Button action={bot.method("trivia_points")} args={{ action: "reset", member: row.user_id }} label="Reset points" tone="danger"
            confirm="Their points go back to 0, this week's and this month's too, and their streaks start again." submit="Reset points">
            <Text title>Reset {row.name}'s points?</Text>
          </Button>
        </Section>
      )}
    </Window>
  </Page>
);
