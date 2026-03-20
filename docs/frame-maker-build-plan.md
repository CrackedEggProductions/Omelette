# Frame Maker Build Plan

## Purpose

This note defines the next real build target for Omlette's Frame Maker.
The immediate goal is no longer just a preview-only generated frame builder.
The immediate goal is a reliable builder that lets a user:

- choose border thickness
- choose border colour
- choose background colour
- choose a pattern overlay
- choose a pattern colour
- add optional mild jitter to the generated frame
- see a rendered preview update as those options change
- save an assembled frame output

This is the next minimum useful Frame Maker baseline.

## Minimum v1 Scope

### Controls

The next complete Frame Maker version should support these controls:

- `Border Thickness`
  - slider input
- `Border Colour`
  - hex input
  - native colour picker input
- `Background Colour`
  - hex input
  - native colour picker input
- `Pattern Overlay`
  - `Circles`
  - `Squares`
  - `Triangles`
  - `Horizontal Stripes`
  - `Vertical Stripes`
- `Pattern Colour`
  - hex input
  - native colour picker input
- `Jitter`
  - simple toggle
  - help text explaining that jitter introduces mild variation each time the frame is generated to help reduce repetitive Facebook signals

### Preview

The preview pane should:

- render immediately when any of the above values change
- use a generic white placeholder image area in the centre
- generate the border region around that placeholder
- fill the border region with the selected background colour
- draw the selected pattern repeatedly across the border region in the selected pattern colour
- make the pattern continue naturally behind the inner image area, even though the inner area displays as plain white in preview

This keeps the preview logic aligned with how a real framed image would be generated later.

### Saved Output

The build must also support a real saved output path:

- generating a new assembled frame file from the source image plus current frame settings
- returning the saved output path to the queue/editor flow
- keeping preview output and final output conceptually separate if that helps implementation

## UI Structure

### Basic Mode

Basic mode should be the default and should contain:

- Border Thickness
- Border Colour
- Background Colour
- Pattern Overlay
- Pattern Colour
- live preview pane
- optional save profile action if already stable
- jitter toggle with clear help copy

Basic mode should feel self-contained and useful without any advanced knowledge.

### Advanced Mode

Advanced mode comes after the above works properly.
It should extend the builder with:

- more precise generated pattern controls
- more detailed spacing or scale controls where relevant
- custom background graphic loading
- custom frame overlay loading

Icon graphics remain visible in the main panel rather than being buried in advanced-only frame graphic tools.

## Rendering Model

The generated preview/render pipeline should follow this order:

1. Create a full frame canvas at a fixed preview size.
2. Fill the full canvas with the chosen background colour.
3. Draw the chosen pattern across the entire canvas using the chosen pattern colour.
4. Reserve a centred white content rectangle to represent the base image.
5. The visible frame is therefore the surrounding border region.
6. If jitter is enabled, apply small bounded variations to eligible visual properties before writing the final output.

This order matters because it makes the pattern feel continuous and avoids fake-looking patchwork edges.

## Pattern Definitions For v1

These pattern generators need to exist first:

- `Circles`
  - repeated filled circles on a regular grid
- `Squares`
  - repeated filled squares on a regular grid
- `Triangles`
  - repeated filled triangles on a regular grid
- `Horizontal Stripes`
  - repeated horizontal bands
- `Vertical Stripes`
  - repeated vertical bands

The first pass should favour clean, predictable output over parameter depth.

## Technical Steps

### Step 1: Simplify the current Frame Maker UI

- remove or hide unrelated legacy controls from the default path
- make the minimum five controls the obvious centre of the modal
- keep the preview pane visible beside or beneath the controls

### Step 2: Add a proper colour-input pair component

For each colour field:

- add a text input for hex values
- add a native `input type="color"`
- keep both values in sync
- normalise to valid hex on change

### Step 3: Define a focused Frame Maker state model

Add a clean generated-frame state shape for:

- `borderThickness`
- `borderColor`
- `backgroundColor`
- `patternType`
- `patternColor`
- `jitterEnabled`
- `renderVariantSeed` or equivalent generation input if needed

This should be separated from older experimental fields where practical.

### Step 4: Build renderer-side preview drawing

Implement a preview renderer that:

- uses `canvas`
- draws the background
- draws the selected pattern
- masks out or overlays the white inner image rectangle
- rerenders on every relevant control change

This preview renderer should not depend on the later full export pipeline.

### Step 5: Build the real frame render/save pipeline

- replace the placeholder backend path that currently returns the original image
- generate an assembled frame output file
- make that saved file reusable by queue items and post editing

### Step 6: Connect preview updates to form changes

- each control change should update state
- each update should trigger preview redraw
- no manual preview button should be required for the minimum builder flow

### Step 7: Persist the generated-frame settings

- store the values in Frame Maker state
- restore them on relaunch
- ensure selected values reopen cleanly

### Step 8: Connect builder output to queue/editor frame settings

Once preview is correct:

- save the chosen generated-frame settings onto posts that use Frame Maker
- ensure the same settings can be reused later in editor mode
- ensure the saved assembled frame path is what gets attached where appropriate

## Deferred Until After v1 Minimum

These should not block the first useful builder:

- imported custom background graphics
- imported frame overlay graphics
- large preset libraries beyond the initial five patterns
- complex gradient systems
- fine-grained per-pattern geometry controls
- heavy-duty variation tuning beyond mild jitter

## Acceptance Criteria

The first frame-builder milestone is done when:

- Frame Maker opens reliably
- the user can control border thickness with a slider
- the user can choose border colour
- the user can choose background colour
- the user can choose one of the five required patterns
- the user can choose pattern colour
- the user can enable or disable jitter
- the preview updates live after each change
- the preview visibly shows the chosen frame design around a white placeholder image area
- the chosen values survive app restart
- the app can save an assembled frame output rather than only reusing the source image path

## Next Coding Order

When implementation starts, code in this order:

1. replace the backend placeholder with a real frame render/save path
2. convert border thickness to a slider and do the first size-control slider pass
3. add the jitter toggle and state shape
4. keep live preview aligned with the real render model
5. persist and reload the expanded frame settings
6. reconnect profiles and advanced options only after the saved-output path is working
