# Hide a node

Hide a node when its recordings are false, or its name or location is abusive or spam. A node that has
only gone quiet does not need hiding: it keeps its public record.

Run these in the Supabase SQL editor, on the production project. The node's id is in its page link and
in the Slack alert.

```sql
select public.hide_node('<id>', '<reason>');
```

It returns the node's name: check that it is the node you meant. The reason is private. Write an
apostrophe in it twice (`''`). Hiding a node that is already hidden keeps the first reason.

```sql
select public.unhide_node('<id>');
```

It returns the name too, and brings back everything recorded before the hide.

To list the hidden nodes:

```sql
select * from public.hidden_nodes;
```

## While a node is hidden

- Nobody sees it or its records on the site, including its steward.
- Its uploads are refused, and those records are lost. Unhiding does not recover them.
- Its account cannot register another node while it owns a hidden one.

## What hiding does not undo

- Share images already cached elsewhere, and a banner photo opened by its direct storage link.
- Species that the node's detections added to `species`.
- The node's id: anyone can list which ids are hidden, but not their names or the reasons.
- After an unhide, the node-status check may report the gap as an offline period.
