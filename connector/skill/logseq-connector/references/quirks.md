# Connector quirks

Behaviour that surprises people, and what to do about it.

| Quirk | What to do |
|---|---|
| A node value can't point at a page created earlier in the same `batch_insert_block_trees` call | Create the pages in one call, then set the linking properties in a second. |
| `update_property` responses can show the old title | Confirm a rename with `get_property`. |
| `#word` that isn't an existing tag is stored escaped (`\#word`) and listed under `escaped` | Create the tag first (only when asked), or tag through the Tags property. |
| Writes are rate-limited to about 20 a minute | Write a body in one call, batch properties, and batch title edits with `batch_update_blocks`. |
| Templates apply only when tagging in the Logseq app | Write the template's structure yourself. |
| Removing one tag or one value of a many-valued property | `delete_block_property` with `value` inside `body` (or a `batch_delete_block_property` entry with `value`) removes just that one. Repeating it answers 400 because the value has gone: read the block before reporting a failure. Links in text can't be value-deleted; edit the text. |
| A `batch_set_block_property` call is atomic | One bad entry refuses the whole call, naming the entry. Fix it and resend. |
| `delete_property` asks the user for approval in claude.ai | Expect the prompt; under a `write-no-delete` token it is refused. |
| A `[[word]]` link whose title matches a property links to the property | Check backlinks before renaming a property; change such links to plain words. |
| A property's classes and a tag's extends can't be set through value writes (400 naming the entry) | Change them with `update_property` (classes) or `update_tag` (extends) in their own call first. |
| A tag or page given by title resolves only when exactly one visible one has that title | Pass the UUID for namespace tags or shared titles. |
| A text or URL value given as another block's value-block UUID is refused | Pass the text or URL itself. |
| Built-in type tags (Journal, Whiteboard, PDF Annotation, Property, Asset), Page or Tag in a Tags list are refused, naming the entry | Never add them. Use `promote_page_to_tag` to make a page a tag, `create_page` for a new page. Sending back a type tag the entity already holds is fine. |
| A promoted tag is not a page any more | Read it with `get_tag`, not `get_page`. |
| A choice title resolves only among that property's own choices | Set a choice by its title or UUID; a value outside the choices is refused with the valid ones listed. |
| A bare JSON number is never a database id | A text property stores it as text; a node property matches it as a title. Send integers above 2^53 as strings, and give a page whose title is a number by its UUID. |
| `update_property` with `convert_values` deletes the old value blocks | Dry-run it, add any unmatched text as a choice in the same call, and read what is deleted or still referenced before acknowledging. |
