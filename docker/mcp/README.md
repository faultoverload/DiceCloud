# MCP server

A small container that lets an AI assistant use your self-hosted DiceCloud through the
[Model Context Protocol](https://modelcontextprotocol.io): look up a character's stats, build
and edit characters, and press the sheet's buttons — attacks, spells, checks, damage, rests.
It runs next to the app as a sidecar.

- Logs in to DiceCloud as one account and talks to it the way the web client does (DDP over a
  websocket). It can only see and change what that account can.
- Rolls happen on the DiceCloud server and are written to the character's log, so players see
  them on the sheet like any other roll.
- Serves MCP over HTTP at `/mcp`, behind a bearer token.
- Keeps a character subscribed for ten minutes after it last used it, as an open sheet in a
  browser would. DiceCloud recalculates a character only while someone has it open, so
  without this a change such as filling a slot would not show in the sheet's numbers.
- Has no database access and stores nothing.

Image: `ghcr.io/faultoverload/dicecloud-mcp`, built by `.github/workflows/mcp-image.yml`. It
needs a DiceCloud image from this fork that has the headless methods (see
[Server methods](#server-methods)); `ghcr.io/faultoverload/dicecloud` from the same branch or
later does.

## Setting it up

1. **An account for it.** Register a separate account in your DiceCloud, for example `hermes`,
   rather than using your own. Two reasons:
   - It can do exactly what the account can. With its own account, it sees only the characters
     players share with it, and players can take that access away.
   - DiceCloud keeps 20 login sessions per account and drops the oldest. The server resumes
     its session when it reconnects, so it normally holds one, but a separate account keeps it
     out of yours entirely.

   The account needs the libraries you want it to build characters from: subscribe it on the
   Community Libraries page, as for any user.

2. **A token** for MCP clients, at least 16 characters: `openssl rand -hex 24`.

3. **The sidecar**, in the same compose file as the app. The
   [main README](../../README.md#quick-start) has the complete file; the part that matters is:

   ```yaml
   services:
     dicecloud-mcp:
       image: ghcr.io/faultoverload/dicecloud-mcp:latest
       restart: unless-stopped
       depends_on:
         dicecloud:
           condition: service_healthy
       environment:
         DICECLOUD_URL: http://dicecloud:3000
         DICECLOUD_USERNAME: hermes
         DICECLOUD_PASSWORD: ${MCP_DICECLOUD_PASSWORD:?set MCP_DICECLOUD_PASSWORD in .env}
         MCP_TOKEN: ${MCP_TOKEN:?set MCP_TOKEN in .env}
       ports:
         - "8080:8080"
   ```

   It reaches the app over the compose network, so `DICECLOUD_URL` is the service name, not
   the public address. Put the password and token in `.env`, not in the compose file.

4. **Start it** and check the log:

   ```
   {"time":"…","message":"listening","port":8080,"dicecloud":"ws://dicecloud:3000/websocket","readOnly":false,"auth":true}
   {"time":"…","message":"logged in to DiceCloud","userId":"…"}
   ```

   A wrong password shows up here straight away. `GET /healthz` answers 200 once DiceCloud can
   be reached and the account can log in, and 503 with the reason otherwise; the image's
   health check uses it.

5. **Share characters with the account.** In DiceCloud, open a character, choose Share, and
   add the account as a writer (or reader, for lookups only). Characters the assistant creates
   belong to the account; it can share them or hand them over with `share_character`.

6. **Point your MCP client at it.** For Hermes, in `config.yaml`:

   ```yaml
   mcp_servers:
     dicecloud:
       url: http://your-server:8080/mcp
       headers:
         Authorization: Bearer <MCP_TOKEN>
       timeout: 60
   ```

   Any client that speaks streamable HTTP works the same way: the URL ends in `/mcp` and every
   request carries `Authorization: Bearer <MCP_TOKEN>`.

## Settings

All settings are environment variables. Each secret can instead be read from a file named
by the same variable with `_FILE` on the end (`DICECLOUD_PASSWORD_FILE`, `MCP_TOKEN_FILE`), for
Docker secrets; the file wins when both are set.

| Variable | Needed | Meaning |
| --- | --- | --- |
| `DICECLOUD_URL` | yes | The app's address as this container reaches it, such as `http://dicecloud:3000`. `https://` works too. |
| `DICECLOUD_USERNAME` | yes | Username or email of the account it logs in as |
| `DICECLOUD_PASSWORD` | yes | That account's password |
| `MCP_TOKEN` | yes | Bearer token MCP clients must send, at least 16 characters |
| `MCP_ALLOW_NO_TOKEN` | no | `true` to run without a token. Only where nothing untrusted can reach the port. |
| `MCP_READ_ONLY` | no | `true` to offer only the 11 tools that read; nothing can be changed or rolled |
| `PORT` | no | Port to listen on inside the container, default `8080` |
| `HOST` | no | Address to listen on, default `0.0.0.0` |

The server refuses to start with a missing or bad setting and lists every problem at once.

## Tools

Ids are DiceCloud's 17-character ids. Characters come from `list_characters`; properties (the
things on a sheet: attributes, skills, actions, spells, items, slots) from the reading tools.

**Reading**

| Tool | What it does |
| --- | --- |
| `list_characters` | Characters the account owns or that are shared with it, and its access to each |
| `get_character` | The front of the sheet: level, classes, ability scores and modifiers, saves, skills with passive scores, hit points, armor class and other stats, resources, spell slots, hit dice, conditions, toggles |
| `get_stats` | Looks up variables by name (`strength`, `armor`, `proficiencyBonus`, `perception`, …) |
| `list_actions` | Actions and attacks: attack bonus, uses left, resources consumed, whether they can be used now |
| `list_spells` | Spells with level, prepared and castable, casting details, and the spell slots left |
| `find_properties` | Finds properties on a sheet by name, variable name or type |
| `get_property` | Everything about one property, without the engine's working data |
| `get_log` | The newest entries of the character log |
| `list_slots` | Slots (ruleset, race, background, …) and classes: what fills them, room left |
| `list_slot_fillers` | Library content that fits a slot, or the next levels of a class |
| `search_library` | Searches the account's libraries by name or tag |

**Changing**

| Tool | What it does |
| --- | --- |
| `create_character` | Creates a character; with exactly one ruleset available it is added automatically |
| `update_character` | Name, alignment, gender, color, pictures |
| `share_character` | Gives a user read or write access, takes it away, or makes them the owner (the account keeps write access) |
| `insert_from_library` | Copies library content into a slot, under a property, or onto the sheet |
| `update_property` | Sets one field of a property, as editing it on the sheet does (`"name"`, `"baseValue.calculation"`, …) |
| `adjust_quantity` | Adds to, removes from or sets an item's quantity |
| `equip_item` | Equips or unequips an item |
| `flip_toggle` | Switches a toggle on or off |
| `remove_property` | Removes a property and what is under it, or restores it |

**Rolling** — these write to the character log

| Tool | What it does |
| --- | --- |
| `use_action` | Uses an action or attack: attack roll, damage, saves, resources, buffs |
| `cast_spell` | Casts a prepared spell; without `slotLevel` it uses the lowest slot left that is high enough |
| `roll_check` | Ability check, skill check or saving throw, optionally against a DC |
| `adjust_attribute` | Damages, heals or sets hit points, a resource, hit dice or a spell slot |
| `rest` | Short or long rest |

Advantage is `advantage`, `disadvantage` or `normal`; leave it out to use what the sheet says.

### Choices

Some actions ask a question part-way through, such as a choice branch in a feature. On the
sheet that is a dialog; here the tool stops and answers with the options:

```json
{
  "status": "needs-input",
  "question": "Choose 0 to 1 of these options (choice 0)",
  "options": [
    { "id": "kH3…", "name": "Fire", "type": "folder" },
    { "id": "p9W…", "name": "Attribute damage", "type": "adjustment", "summary": "hitPoints changed by 5" }
  ],
  "howToAnswer": "Call again with the same arguments and choices set to [] plus one more list holding the chosen option ids. …"
}
```

Call the tool again with `choices: [["kH3…"]]`. An action with several questions is answered
one at a time, each answer appended to `choices`. Until every question is answered nothing is
rolled or written, and every call rolls fresh dice.

### What it does not do

- Targeting is limited to the character itself and creatures on the same tabletop, as on the
  sheet. Leaving `targetIds` out rolls without a target.
- No library editing, tabletop management, account settings, or uploads.
- `update_property` cannot change a property's type, parent or position; DiceCloud refuses that.

## Security

- Anyone with the token can do whatever the account can on every character shared with it.
  Treat the token like the account's password.
- Plain HTTP carries the token readably. Keep the port on a private network, or put it behind
  a reverse proxy with HTTPS.
- With `MCP_READ_ONLY=true` the tools that change or roll anything are not offered at all.
- The log has one line per tool call (name, success, time taken, error code) and never the
  arguments, the password or the token.

## Server methods

The sheet runs actions in the browser, asks the player its questions, and sends the answers to
the server to replay. A client without the sheet cannot do that, so this fork adds two methods to
the app (`app/imports/server/headless/`). Any DDP client logged in to DiceCloud can call them.

**`actions.runHeadless`** applies an action on the server in one call. Arguments, as one object:

| Field | For | Meaning |
| --- | --- | --- |
| `creatureId` | all | The acting creature; needs write access |
| `kind` | all | `action`, `castSpell`, `check`, `damage` or `rest` |
| `propertyId` | `action`, `castSpell`, `damage` | The action, spell or attribute |
| `slotId` / `slotLevel` | `castSpell` | Which spell slot; default the lowest one left that is high enough |
| `ritual`, `withoutSpellSlot` | `castSpell` | Cast without a slot where the spell allows it |
| `variableName`, `dc` | `check` | Skill, save or ability by variable name, and an optional DC |
| `operation`, `value` | `damage` | `increment` (positive damages, negative heals) or `set` |
| `restType` | `rest` | `shortRest` or `longRest` |
| `targetIds` | `action`, `castSpell` | The creature itself, or creatures on its tabletop |
| `advantage` | all | `1`, `0` or `-1` for every advantage and check prompt; default the sheet's |
| `choices` | all | Answers to choice prompts in order, each a list of option ids |

It returns `{ status: 'done', actionId, log }` with the log entries written, or
`{ status: 'needs-input', kind: 'choose', index, options, min, max }` having written nothing.
It applies the same rules as the sheet: an inactive action and an unprepared spell are refused.
Dice come from the same server-side roller as `actions.runAction`, so a client cannot choose
its rolls. Limit: 10 calls per 5 seconds.

**`libraryNodes.searchHeadless`** — `{ searchTerm, type?, creatureId?, limit? }` — is the
search behind the sheet's "insert from library" dialog, which as a publication takes its
search term in a form only the web client can send. It returns up to 100 nodes that opted in to
search, with their library's name.

## Development

```bash
cd docker/mcp
npm ci
npm test                       # unit tests, no Docker needed

# end-to-end, against DiceCloud and this image (amd64 only, as the app image is)
docker build -t dicecloud:local .                                            # from the repository root
docker build -f docker/mcp/Dockerfile -t dicecloud-mcp:local docker          # context is docker/
docker/mcp/test/run.sh dicecloud:local dicecloud-mcp:local
```

The image's build context is `docker/` because the server uses the library sync's DDP client
(`docker/library-sync/src/ddp.mjs`). `Dockerfile.dockerignore` keeps everything else out.

`test/run.sh` starts the app, a throwaway MongoDB and two MCP containers (one read-only) on a
private Docker network, creates two users and a small library, and calls every tool through the
MCP SDK's own client: building a character from slots, reading it, rolling, changing and sharing
it, and checking that the read-only server refuses changes and that no secret reaches the log.
It removes everything it started.

The smoke test in [`docker/smoke-test`](../smoke-test/README.md) covers the server methods
directly.
