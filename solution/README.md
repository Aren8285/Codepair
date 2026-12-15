# Interview task — top words

This folder is the candidate's workspace. Only files under `solution/` are
writable, so every change belongs here.

## Task

Implement `topWords` in `main.ts`:

- Split the text into words on any whitespace.
- Lower-case every word and drop anything that is not a letter, digit or `'`.
- Ignore words shorter than two characters.
- Return the `limit` most frequent words, highest count first.
- Break ties alphabetically, so the result is stable.

Examples:

```ts
topWords('the cat the dog the bird', 2);
// [{ word: 'the', count: 3 }, { word: 'bird', count: 1 }]

topWords('', 5);
// []
```

## Running the tests

```sh
npx tsx --test solution/main.test.ts
```

The first run fails on purpose: the tests describe the behaviour to build.
