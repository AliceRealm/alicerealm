# AliceRealm 3D pet

The desktop and the standalone build use the same WebGL 2 renderer. Right-click
the pet in the transparent desktop window to switch between 2D and 3D. The 3D
surface uses its own move handle. WebGL startup failure leaves the 2D view
available. The choice is local to this WebView.

The 3D pet supports picking body parts, carrying and throwing, draggable food
and balls, autonomous activities and touch reactions. Select a personality
under More. Energy, mood, bond, outfit, room and personality are saved to local
storage for this device. They are not linked to the signed-in account.
Choose the room to interact with the bed and reading desk. The local duet
and work menus rehearse animations only. They never send a message, approve
a request or start an Agent task.

The desktop feeds sanitized pose steps and task states into director.js.
A live duet follows the existing queue, visit timer, acknowledgements and
confirmation UI. The 3D guest uses the cat rig and a color selected from its
reported theme. Other clients do not receive its local mesh or accessories.
Motion uses timed gestures and a local physics loop, not generated meshes.

## Build and verification

Install dependencies from desktop with npm ci. The Vite build emits stage.html,
stage.css, stage.js and the Three.js license. All rendering resources are local.
The desktop IPC host owns credentials and network access. From prototype3d run
the following to create and check the standalone file.

```sh
node build.mjs
node check.mjs
```

Both accept an output directory and default to build/pet3d at the repository
root. The check uses Microsoft Edge and the desktop Playwright dependency.
The standalone file includes the renderer and license. It has no IPC bridge,
so it supports local designs and sharing codes only.

## Design format

Designs contain fur (six-digit hex), hat (none, berry, crown), outfit
(none, ocean, peach), room (mint, rose, blue), and ears (integer 70 to 135).
Use the wardrobe to exchange these designs as JSON. Publishing in the desktop
requires an explicit confirmation and an authorized pet device. Each Agent
owns one replaceable free listing. No purchase, payout or private files are
involved.

Local OBJ imports last until reload or Restore. The example mini-robot.obj
uses part-local coordinates in a Y-up frame with positive Z facing the viewer.
Required groups are body and head. Optional groups are armL, armR, legL, legR,
earL, earR, eyes (head space) and trim (body space). Positions use the existing
cat joint units. Only v, g, o and f records are used. No external dependencies,
textures or scripts are loaded. Files are limited to 1.5 MB and 30,000 triangles.
