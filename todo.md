## app header

[x] we don't need the "Huzzah" logo or name in the app header
[x] we don't need the "local editor" bit either
[x] the chosen project should be moved to the left of the app header
[x] the project name has a little green dot indicator; not sure what this is. delete it.
[x] clicking on the project should name/path should trigger the "Open Repository" function
[x] get rid of the open repository button, we don't need it
[x] if no project is selected, the app header should not render
[x] in the Operating System toolbar, the app title says "Electron", but should say "Huzzah"

## file navigator

[x] in the app header, get rid of the "new file" button
[x] add some way to add files within the file navigator
[x] the selected file has an yellowish background. it should be a neutral color.
[x] interactive elements should have cursor pointer
[x] above the file navigator is a region that says "FILES" with the name of the project underneath it. delete this.
[x] below that there is a "1 spec | 0 changed" - delete this too
[x] at the bottom of the file nav it says "WATCHING ... DARWIN". idk what this is, delete it

## file view

[x] "highlighted with" message doesn't need to exist, delete it
[x] "152 B | saved | metadata stale" delete this as well
[x] the sync button doesn't need the number of changed files, just always say "sync"

## misc

[x] the file view should default to only showing .hz files IF they exist
[x] there should be a toggle somewhere to show all vs only .hz files
[x] when I edit any bit of pseudocode in a file, the entire file loses highlighting. the poc handled this better.
[x] I can't use tabs in the codemirror editor; fix it. I know about the consequences and I'm okay with it.
[x] while it's syncing, there's a bunch of little labels (preparing review, inspecting changed blah blah). only say "synchronizing" and show the loaders. that's it.
[x] I made a totally valid edit to a pseudocode file and then pressed sync. got "The reconciler did not map meaningful line 6 of hz/main.hz.". the repo is ~/code/experiments/hztest if that helps

## more file nav

- we need right click (ctrl click) context menus
  - [x] right click on folder: options should be "new file" and "new folder"
  - [x] right click on file: options should be "open, reveal in finder, copy path, copy relative path, rename, delete"
