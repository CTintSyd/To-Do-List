# To Do

Chris's to-do lists as an installable, offline-first web app: https://ctintsyd.github.io/To-Do-List/

- **Works offline.** A service worker keeps the app files on the device, and Firestore keeps a full copy of the data. Changes made offline upload automatically when the connection returns.
- **Sign in** with the Firebase Email/Password account. Data lives at `users/<uid>/{groups,lists,tasks}`.
- A small copy of open due/reminder tasks is kept at `digests/<token>` for the daily 5:55am summary.
- `config.js` holds the Firebase web config (public identifiers, not secrets).

**Install on iPhone:** open the link in Safari → Share → Add to Home Screen.

**Rebuild `app.js`** after editing `src/main.js`:
```
npm install firebase@10.14.1 esbuild@0.24.2
npx esbuild src/main.js --bundle --minify --format=iife --target=es2020,safari15 --outfile=app.js
```
