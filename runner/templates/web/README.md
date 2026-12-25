# {{title}}

{{description}}

## Run it

It needs Node 24.2 or later. `npm ci` installs the packages it uses, once there is a `package-lock.json`.

```sh
npm start
```

Then open <http://localhost:3000>. `PORT` chooses another port.

## Work on it

```sh
npm run lint
npm test
```

- [`docs/specification.md`](docs/specification.md) says what it must do.
- `public/` holds what the browser gets, as it is: there is no build step.
- `src/server.js` serves it. What the browser cannot do alone goes there, and what must last goes in `data/`.
- A package the browser uses gets its own route in `src/server.js`, one file of `node_modules/` at a time.

License: [CC BY-NC 4.0](LICENSE).
