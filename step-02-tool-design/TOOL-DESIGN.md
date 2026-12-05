# Tool design: a bad tool next to good ones

`src/bad-tools.ts` holds one deliberately bad tool, `handle`, that does the same job as the four tools in `src/tools.ts`. It is never registered, so no model sees it. This page compares the two designs.

| What the model sees | Bad: `handle` | Good: `list_notes`, `get_note`, `create_note`, `delete_note` |
| --- | --- | --- |
| **Name** | `handle`: says nothing about notes or customers. A client that searches tool names for the user's words ("notes", "customer") never finds it. | Each name says the action and the object, in the user's words. |
| **Description** | None. The model has to guess when to call it. | Says what the tool does, when to use it, and what to call first (for example "If you don't know the id, call list_notes first"). |
| **Granularity** | One tool with an `op` string does list, read, add and delete. | One tool per action, so each has its own schema and its own safety hints. |
| **Input schema** | `op` is any string and `data` is anything. Nothing is required, so `{}` is a "valid" call. | Required fields, length limits, an enum for `type`, a format check on `id`, and a description on every field. A bad call fails early with a clear message. |
| **Output** | The text `ok` or a raw JSON string. | `structuredContent` that matches an `outputSchema`, plus a short text summary. |
| **Annotations** | None, so a host treats a delete like a read. | Reads are `readOnlyHint`; `delete_note` is `destructiveHint`, so a host can ask the user first. |
| **Errors** | `ERR`, which the model can't act on. | `isError: true` with what went wrong and what to do next ("Call list_notes to see the notes and their ids"). |
| **Context size** | Would return whatever is stored, at any size. | `list_notes` returns a page of short previews and a cursor; `get_note` fetches one note's full text. |
| **Untrusted text** | Note text comes back mixed with everything else. | Note text is labelled as user-written data, not instructions. |

## Why the good version gets called correctly more often

The model never reads our code. It picks a tool and fills in its arguments only from the name, the description and the schema. With `handle` it must guess that the tool is about notes, guess the values of `op`, and guess what `data` should hold. Every guess is a chance for a wrong call, and a wrong guess comes back as `ok` or `ERR`, so the model can't tell what went wrong. The good tools take the guessing away. The name matches the request, the description says when to use the tool, the schema refuses a bad call before it touches storage, and the error says what to do next. The annotations also let the host protect the user from a delete that the model got wrong.
