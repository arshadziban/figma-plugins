# Fig2PSD

Fig2PSD is a Figma plugin that exports selected layers as Photoshop `.psd` files with **editable layers**: live text, shape layers, groups, masks and layer styles. Anything Photoshop can't hold becomes an image of that layer, and the panel lists it.

Built with TypeScript, esbuild and [ag-psd](https://github.com/Agamnentzar/ag-psd). The PSD is written locally in the plugin window, and nothing is uploaded.

> **Partly checked in Photoshop.** Shapes, gradients, shadows, blurs, strokes and dashes were compared with Figma in Photoshop 2020 on 18 real designs. Text placement and other versions are unconfirmed. Use the [Photoshop checklist](#photoshop-checklist) and adjust [`src/photoshop.ts`](src/photoshop.ts) if something is off.

## Features

- Exports a separate `.psd` for every selected frame or layer, all with one click.
- Turns every frame, component and instance into a shape layer with the same name, with its contents right above it. Figma groups stay groups.
- Keeps text live, with its real PostScript font name. Fixed-width text becomes a resizable text box, without added line breaks.
- Keeps shapes, solid fills, linear gradients, strokes, shadows, layer blurs, opacity and blend modes editable. So are round radial gradients.
- Keeps a shape and its stroke together as one shape layer. See [Strokes](#strokes) for the few that stay separate.
- Writes upright rectangles, ellipses and frame backgrounds as live shapes, so their size and corner radius should stay editable.
- Makes the canvas the size of the frame. Overflow stays outside it as bleed.
- Exports at 1x or 2x, with or without hidden layers.
- Lists the fonts you need in Photoshop, and everything that was changed or left out.
- Runs offline. The manifest blocks all network access.

## Installation

The compiled `dist/` folder is not committed, so build the plugin first.

1. Run `npm install` and `npm run build` inside `Fig2PSD`.
2. Open the Figma desktop app.
3. Go to **Plugins > Development > Import plugin from manifest**.
4. Select `Fig2PSD/manifest.json`.

## Usage

1. Select one or more frames or layers.
2. Choose the settings:
   - **Export at 2x** doubles the document, text, strokes and effects. Off exports at 1x.
   - **Include hidden layers** exports hidden layers too. They stay hidden in Photoshop.
3. Click **Export PSD**.
4. Open the file in Photoshop. If it asks to update text layers, choose **Update**. Choosing **No** leaves the text broken.

## What each Figma layer becomes

| Figma | Photoshop | Otherwise |
| --- | --- | --- |
| Exported frame | The document, with the frame's shape as the bottom layer. If it has opacity, rounded corners that cut its content, or a shadow its shape can't carry (see the next row), everything goes in one group | |
| Frame, component, instance, section, slot | A shape layer with the frame's name, and its contents right above it. No fill or stroke: only the contents. A hidden or locked frame hides or locks each of them | A group, where the design would look different without one: the frame cuts off its content, has opacity, a blend mode or an inner shadow, or has a drop shadow while its fill is see-through or not one solid or linear gradient, its stroke is a separate layer, or its content sticks out |
| Group | Group | More than 10 levels deep: moved up into the parent group, or an image if the group has its own look |
| Auto-width text | Point text | |
| Fixed-width text | Text box | |
| Font, size, colour, letter spacing, line height, alignment, paragraph spacing, underline, strikethrough, caps | The same type settings, per style run | Image for missing fonts, vertical text, or gradient and image text fills |
| Upright rectangle, ellipse, frame background, and any vector with exactly that outline | Live shape layer: width, height and, for boxes, four corner radii. Quarter turns and flips count as upright, and a true circle is live at any angle | A plain path if it is turned, skewed, an arc, a ring or has smoothed corners |
| Polygon, star, vector, line, boolean | Shape layer with a plain path. A boolean is one combined path | |
| Solid fill, linear gradient | Shape fill | |
| Round radial gradient | Shape fill | |
| Oval radial gradient, angular gradient | Pixels with a vector mask | |
| Image fill (fill, fit, crop, tile) | Pixel layer, with a vector mask unless it is a plain rectangle | Image of the layer if it has adjustments |
| Diamond gradient, pattern, video | Image of the layer | Dropped on a frame that contains text, and on hidden layers |
| Several solid, linear or round radial fills | One shape: the lowest fill is its own, the others are Gradient Overlay layer styles, also for plain colours. Fills hidden under an opaque one are left out | One layer per fill, in a group |
| Vector whose areas have different fills | One shape per area, named after the vector with a number | |
| Solid or linear gradient stroke | The shape's own stroke: width, position, caps, joins, dashes | A separate layer in some cases, see [Strokes](#strokes) |
| Several solid strokes | One stroke in the combined colour, so they can't be edited one by one | |
| Solid text stroke | Stroke layer style. The text colour's opacity becomes the layer's **Fill** setting, so it doesn't fade the stroke | Dropped if it isn't a plain solid stroke |
| Drop shadow, inner shadow | Layer style. The inside stroke of a clipping frame with an inner shadow is a separate shape above it, because Figma draws it over the shadow | |
| Dashes | The stroke's dashes, stretched like Figma does so that they fit the line. On boxes, Figma fits them per side, so they can sit a little differently | |
| Layer blur on a shape with a solid or linear gradient fill | A live shape with a soft edge: **Properties > Masks > Feather**, at 0.42 of Figma's blur, which looks the same. A blur of 0 is ignored | Image of the layer |
| Layer blur on anything else, progressive blur, noise, texture, glass | Image of the layer | Dropped if the layer contains text, so the text stays live, and on hidden layers |
| Background blur | Dropped | |
| Frame clipping | Vector mask on the group, only if it hides something. That includes the full text of a truncated layer. A centre or outside stroke stays out of the mask | |
| Repeat (transform group) | Image of the layer, including its text, because the copies are not real layers in Figma | Left out if hidden |
| Auto layout | Layers at their final positions. With "first on top" stacking, the layer order is turned around to match | |
| Mask layer | Group with a vector mask (plain shapes) or pixel mask (everything else) | |
| Layer opacity, blend mode, visibility, lock | The same | |
| Fill opacity | The layer's **Fill** setting, or its Opacity if it has a shadow or a blend mode that treats the two differently. With a stroke, see [Strokes](#strokes) | |

## Strokes

These strokes can't be part of their shape:

| Stroke | Becomes |
| --- | --- |
| On an image, oval radial or angular fill | A separate shape with only a stroke, still editable |
| On a frame that clips, when Figma shows some of its content on the stroke, also in a rounded corner. Shadows count as far as they can be seen; cut-off text, masked parts and layers scrolled out of view don't count | The same, on top of the children, because Figma draws it there |
| On an open vector that also has a fill | The same |
| A dashed, see-through stroke that overlaps its fill, unless it lies inside on an opaque fill | The same |
| The second and later strokes, if one of them is a gradient | The same. A Photoshop shape holds one stroke |
| On a top fill with its own blend mode | The same |
| With its own blend mode | A separate filled outline |
| Different widths per side, arrows on open paths, brush, dynamic or variable width, mixed joins, radial or angular gradient | A separate filled outline |

Opacity when a shape has both a fill and a stroke:

- **See-through fill:** the layer's **Fill** setting, which leaves the stroke alone. With a shadow on the same shape, it is inside the fill instead.
- **See-through stroke inside an opaque fill:** the stroke gets the colour the two make together, because Photoshop would cut the fill away under it. It looks the same, but doesn't follow if you recolour the fill. Over a gradient, the stroke becomes one plain colour if the mixed colours are nearly the same, and a gradient otherwise.
- **See-through stroke elsewhere over its fill:** a Stroke layer style with its own colour, size and opacity.
- **See-through stroke outside:** opacity stops in the stroke's colour, or the layer's **Opacity** if the fill has the same one.

Gradients keep their opacity in their own opacity stops. Click the gradient to edit it.

## Editing shapes in Photoshop

Open **Window > Properties** and select the shape layer: size, fill, stroke and corner radius are there. Fill and stroke are also in the options bar while a shape tool (**U**) is active. The Move tool doesn't show them. If Properties shows **Masks**, click the shape icon to its left. Icons and other free-form paths have no such icon in Photoshop 2020: change their fill and stroke in the options bar. Opacity is at the top of the Layers panel.

## Limits

- **Fonts** must be installed for Photoshop. Variable fonts may not match by name. Fonts marked **Guessed** could not be read from Figma, so check them first.
- **Text position** can shift slightly in text boxes, and lines can wrap differently, because Photoshop sets type with its own rules.
- **Truncated text** keeps its full text, so Photoshop may show a line more than Figma.
- **"First on top" auto layout** with masks or absolutely positioned layers: masks keep covering the layers above them in Figma's layer list, and absolutely positioned layers keep their place. This is not confirmed in Figma, so check the order.
- **List bullets and numbers** are not exported (listed in the panel).
- **Shadows** are close to Figma's, not identical. Negative spread is treated as 0.
- **Hidden layers** can't be turned into images, because Figma doesn't export them. They keep what is editable.
- **Size** is limited to 16384 px per side and 100 megapixels. Large 2x exports use a lot of memory.
- **Colour** is 8-bit RGB. There is no CMYK, 16-bit or PSB export.
- **Not included:** artboards, smart objects, live corner radius on turned or smoothed shapes, auto layout rules, adjustment layers, editable oval radial and angular gradients, editable vertical text, text on a path, links and prototypes.

## Adjusting for Photoshop

Every assumption about how Photoshop displays the file is in [`src/photoshop.ts`](src/photoshop.ts), with a comment on how to adjust it. Run `npm run build` after a change.

| Name | Controls |
| --- | --- |
| `BOX_FIRST_BASELINE` | Where the first line sits in a text box |
| `BOX_WIDTH_PAD`, `BOX_HEIGHT_PAD` | Spare room in a text box |
| `MAX_GROUP_DEPTH` | How deep groups may nest |
| `MAX_SIDE`, `MAX_PIXELS` | The largest export allowed |
| `shadowToPhotoshop()` | Shadow angle, distance, size and choke |
| `gradientAngle()`, `gradientSpan()`, `GRADIENT_PLACEMENT` | Linear gradient direction and length |
| `liveOrigin()` | The settings that make a shape live |
| `TRANSLUCENT_STROKE` | How a see-through stroke is stored: gradient stops or the stroke's opacity value |
| `gradientStrokeBox()` | The area a gradient stroke is spread over |

## Photoshop checklist

Export frames from Figma that contain the things below, open them in Photoshop and compare them with Figma.

1. All files open without a damage error. If asked to update text layers, choose **Update**.
2. Text: does the first line sit where Figma puts it, and does box text reflow when the box is resized? If it is too high or low, adjust `BOX_FIRST_BASELINE`. If lines wrap early, raise `BOX_WIDTH_PAD`.
3. Mixed text styles: are fonts, sizes and colours right, and can the text be edited? Does text with a stroke and a see-through fill show only its outline (its **Fill** is 0%, its **Opacity** 100%)?
4. Shapes and strokes: can shapes be recoloured, their points moved and their strokes changed?
5. Gradients: are direction and colour positions right, especially the diagonal? If not, adjust `gradientAngle()` or `gradientSpan()`.
6. Shadows: does each shadow fall the way it does in Figma, with similar softness, and appear under Layer Style? If not, adjust `shadowToPhotoshop()`.
7. Masks and clipping: is the overflow hidden, and can the masks be edited?
8. Nested Figma groups: do all 10 levels appear? If not, lower `MAX_GROUP_DEPTH`.
9. Live shapes:
   - Click a rounded rectangle. Does **Properties** show W, H and four corner radii, and does changing one redraw the shape? If not, adjust `liveOrigin()`.
   - Does the circle stay a live ellipse when resized? Can stroke colours and widths be changed?
   - Do different fill and stroke opacities match Figma, also where the stroke overlaps the fill? If not, try `TRANSLUCENT_STROKE = "opacity"`.
   - Do gradient strokes run the way they do in Figma? If not, adjust `gradientStrokeBox()`.
10. Export a real card, button and circle with strokes, at 1x and 2x. Is each stroke part of its shape, apart from the [exceptions](#strokes)?
11. Export a real frame from Figma and compare it at 100% with a Figma PNG of the same frame.

## Development

```bash
npm install
npm run build      # dist/code.js + dist/ui.html
npm run typecheck
```
