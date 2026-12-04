# Workspace Canvas

The Canvas is a visual workspace for arranging note cards and database-view
shortcuts. Open **Canvas** in the sidebar, choose notes or databases to add,
and drag cards to arrange them. **Open** navigates to the note or database
inside Driftleaf; removing a card from the canvas does not delete its target.

Canvas references and card positions are encrypted with the branch. Deleting a
note or database also removes its canvas card. A branch can contain up to 100
named canvases, each with up to 500 cards. Use the canvas toolbar to create,
rename, switch, or delete canvases. Names are 1 to 80 characters and must be
unique, ignoring case; Driftleaf explains why a name is refused and keeps the
dialog open so you can fix it. Existing branches migrate their original shared
layout to a default canvas named **Workspace**.

If a canvas entry in a branch is damaged, Driftleaf repairs it when the branch
is read instead of refusing every later canvas change. Notes and databases are
not affected, only the layout of the damaged canvas.

Canvas cards are references, not copies: note contents and database rows remain
in their existing encrypted files. Removing a card leaves its note or database
intact.
