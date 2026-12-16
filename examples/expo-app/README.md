# PocketGraph on a phone

A small Expo app: a garden log as a 3D graph you can turn. Tap a dot to see its links and the words that prove them, then merge two spellings of one plant and undo it.

```bash
cd examples/expo-app
npm install
npx expo start
```

Press `i` for the iOS simulator or `a` for Android, or scan the code with Expo Go. The app uses Expo SDK 58.

`garden.ts` is the plug-in, and `App.tsx` is everything else. To start your own app, copy this folder anywhere: it installs PocketGraph from GitHub.
