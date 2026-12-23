# Orange 3D

This standalone interaction study uses a procedural Three.js cat with a jointed
body and skinned tail. It runs locally in a WebGL 2 browser. It does not launch
Tauri, read windows, contact an Agent or change the installed 2D pet.

With the desktop dependencies installed in the parent directory, run the
following from this directory.

```sh
npm ci
node build.mjs
node check.mjs
```

The build uses the desktop's esbuild and writes a self-contained
`Orange-3D.html` to the repository's `build/pet3d` directory. Both commands
accept an optional output directory. The smoke test uses the desktop Playwright
installation and Microsoft Edge.

Stroke the head, touch the ears, paws or tail, drag the belly and release it,
or double-click empty space to send the cat there. Select a ball or fish and
drag it to guide the cat. Dropped toys use local gravity, bounce and catch
rules. The pet walks and stretches on a timer. Its state resets on reload.
