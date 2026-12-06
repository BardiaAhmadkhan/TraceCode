import { el, button } from '/dom.js';

const named = new Set(
  'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato transparent turquoise violet wheat white whitesmoke yellow yellowgreen'.split(
    ' ',
  ),
);

function colorProperty(name) {
  return (
    name.startsWith('--') ||
    /(?:^|-)color$/i.test(name) ||
    /^(?:background|fill|stroke|outline|border(?:-(?:top|right|bottom|left|block|inline)(?:-start|-end)?)?|column-rule|text-decoration|text-emphasis)$/i.test(
      name,
    )
  );
}
function literalColor(value) {
  if (/^#[a-f\d]{3,4}$|^#[a-f\d]{6}(?:[a-f\d]{2})?$/i.test(value) || named.has(value)) return true;
  if (!/^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(/i.test(value)) return false;
  // Captured declarations have no cascade or device context. Only absolute, literal coordinates are meaningful here.
  const coords = value
    .slice(value.indexOf('(') + 1, -1)
    .replace(
      /^(?:srgb(?:-linear)?|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?)\s+/,
      '',
    );
  return (
    value.endsWith(')') &&
    /^[\d.e+\-%,/\s]+$/.test(coords.replace(/(?:deg|grad|rad|turn|none)/g, '')) &&
    CSS.supports('color', value)
  );
}

export function stylePalette(rules, choose) {
  const context = document.createElement('canvas').getContext('2d'),
    cache = new Map(),
    counts = new Map(),
    ruleColors = new Map();
  const probe = document.createElement('span').style,
    propertyCache = new Map();
  function canonical(key) {
    if (!cache.has(key)) {
      let normalized = null;
      if (literalColor(key)) {
        context.fillStyle = '#010203';
        context.fillStyle = key;
        normalized = context.fillStyle;
        if (normalized === '#010203') {
          context.fillStyle = '#040506';
          context.fillStyle = key;
          if (context.fillStyle !== '#010203') normalized = null;
        }
      }
      cache.set(key, normalized);
    }
    return cache.get(key);
  }
  function colors(property) {
    if (!context || !colorProperty(property.name)) return [];
    const name = property.name.toLowerCase(),
      value = property.value.trim().toLowerCase();
    const direct = canonical(value);
    if (direct) return [direct];
    if (
      !/^(?:border(?:-(?:color|top|right|bottom|left|(?:block|inline)(?:-(?:start|end|color))?))?|outline|column-rule)$/.test(
        name,
      )
    )
      return [];
    const key = name + '\n' + value;
    if (!propertyCache.has(key)) {
      probe.cssText = '';
      probe.setProperty(name, value);
      let fields;
      if (name === 'border' || name === 'border-color')
        fields = ['top', 'right', 'bottom', 'left'].map((side) => 'border-' + side + '-color');
      else if (/^border-(?:block|inline)(?:-color)?$/.test(name))
        fields = ['start', 'end'].map((side) => name.replace(/-color$/, '') + '-' + side + '-color');
      else fields = [name.replace(/-color$/, '') + '-color'];
      const paints = fields
        .map((field) => canonical(probe.getPropertyValue(field).trim().toLowerCase()))
        .filter(Boolean);
      propertyCache.set(key, [...new Set(paints)]);
    }
    return propertyCache.get(key);
  }
  for (const rule of rules) {
    const colorsInRule = new Set(rule.properties.flatMap(colors));
    ruleColors.set(rule, colorsInRule);
    for (const key of colorsInRule) counts.set(key, (counts.get(key) || 0) + 1);
  }
  const entries = [...counts].sort((a, b) => b[1] - a[1]),
    host = el('section', 'declared-palette');
  const label = el('h3', '', 'Declared colors'),
    head = el('header'),
    buttons = el('div', 'palette-colors'),
    controls = el('div', 'palette-actions');
  let active = null,
    limit = 8;
  const swatches = new Map();
  function select(key) {
    active = key === active ? null : key;
    for (const [value, swatch] of swatches)
      swatch.setAttribute('aria-pressed', String(value === active));
    clear.hidden = !active;
    choose();
  }
  const clear = button(
    'Clear color filter',
    () => {
      const previous = swatches.get(active);
      select(null);
      previous?.focus();
    },
    'text-act',
  );
  clear.hidden = true;
  const more = button(
    '',
    () => {
      const first = entries[limit]?.[0];
      limit = Math.min(entries.length, limit + 24);
      draw();
      swatches.get(first)?.focus({ preventScroll: true });
    },
    'text-act',
  );
  function draw() {
    for (const [value, count] of entries.slice(swatches.size, limit)) {
      const swatch = button('', () => select(value), 'palette-color'),
        sample = el('span', 'palette-sample'),
        caption = el('span', 'palette-caption');
      sample.style.setProperty('--sample', value);
      const n = count + ' ' + (count === 1 ? 'rule' : 'rules');
      swatch.setAttribute('aria-label', value + ', ' + n);
      swatch.title = value + ' · ' + n;
      swatch.setAttribute('aria-pressed', String(active === value));
      caption.append(el('code', '', value), el('small', '', n));
      swatch.append(sample, caption);
      buttons.append(swatch);
      swatches.set(value, swatch);
    }
    more.hidden = limit >= entries.length;
    more.textContent = 'Show ' + Math.min(24, entries.length - limit) + ' more colors';
  }
  buttons.setAttribute('role', 'group');
  buttons.setAttribute('aria-label', 'Declared colors');
  const note = el(
    'small',
    'subtle',
    entries.length + ' solid ' + (entries.length === 1 ? 'color' : 'colors') + ' in captured rules',
  );
  head.append(label, note);
  controls.append(clear, more);
  head.append(controls);
  host.append(head, buttons);
  if (entries.length) draw();
  return {
    host: entries.length ? host : null,
    colors,
    selectedColor: () => active,
    matches: (rule) => !active || ruleColors.get(rule)?.has(active),
  };
}
