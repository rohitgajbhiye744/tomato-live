// Tiny local multinomial Naive Bayes model. Only chooses an explanation,
// never a status, location, ETA or cause.
const examples = {
  delay: [
    "why is it late",
    "what is causing the delay",
    "why is my food delayed",
    "taking too long",
    "why am i still waiting",
    "late order",
    "what is the hold up",
  ],
  location: [
    "where is my order",
    "track my food",
    "where is my rider",
    "show current location",
    "order status",
    "when will it arrive",
    "what is my eta",
  ],
};
function words(text: string) {
  return text.toLowerCase().match(/[a-z]+/g) ?? [];
}
const vocabulary = new Set(words(Object.values(examples).flat().join(" ")));
function train(samples: string[]) {
  const tokens = words(samples.join(" "));
  const counts = new Map<string, number>();
  for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  return (query: string[]) =>
    query.reduce(
      (score, t) =>
        score +
        Math.log(
          ((counts.get(t) ?? 0) + 1) / (tokens.length + vocabulary.size),
        ),
      0,
    );
}
const delay = train(examples.delay),
  location = train(examples.location);
export function intent(text: string) {
  const tokens = words(text).filter((t) => vocabulary.has(t));
  return delay(tokens) > location(tokens) ? "delay" : "location";
}
