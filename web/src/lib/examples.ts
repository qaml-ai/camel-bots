/** Example bots: on the landing page, and as the describe box's chips. */
export const EXAMPLES = [
  { emoji: "🎲", name: "mochi", prompt: "Roll dice for our D&D group, with a button to roll again", command: "/mochi roll count:2", reply: "rolled 14 + 7 = **21**" },
  { emoji: "🧠", name: "quizzy", prompt: "Post a trivia question when asked and keep score", command: "/quizzy trivia", reply: "How many hearts does an octopus have?" },
  { emoji: "👋", name: "penny", prompt: "Welcome new members and show them the rules", command: "/penny welcome @kit", reply: "Welcome, kit! Grab a role in #roles" },
];

export const CHIPS = [
  { label: "🎲 Dice roller", prompt: "Roll dice for our D&D group, with a button to roll again and stats for who's luckiest" },
  { label: "🧠 Trivia night", prompt: "Post a trivia question when someone types /trivia, with answer buttons, and keep a leaderboard" },
  { label: "👋 Welcome new members", prompt: "Welcome new members with a friendly message and show them the server rules" },
  { label: "📊 Quick polls", prompt: "Let anyone start a quick poll with /poll and vote with buttons" },
  { label: "⏰ Reminders", prompt: "Let people set reminders like /remind 20m stretch, and ping them when it's time" },
  { label: "☀️ Daily standup", prompt: "Every weekday at 9am, ask the team what they're working on and collect answers in a thread" },
];
