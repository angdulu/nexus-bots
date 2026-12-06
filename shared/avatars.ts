// Generated from assets/avatars/. Do not hand-edit.

export const avatarSetIds = [
  "bits",
  "classics",
  "helpers",
  "bitty-bots",
  "pocket-curios",
  "hermes",
  "shapes",
  "thanksgiving",
  "christmas",
] as const;
export type AvatarSetId = (typeof avatarSetIds)[number];

export const avatarPresetIds = [
  "bits/blok",
  "bits/bloom",
  "bits/boo",
  "bits/bop",
  "bits/drip",
  "bits/glim",
  "bits/hexo",
  "bits/puff",
  "bits/tic",
  "bits/wedge",
  "classics/aeria",
  "classics/biscuit",
  "classics/bolt",
  "classics/cindy",
  "classics/ember",
  "classics/inky",
  "classics/kit",
  "classics/miso",
  "classics/pinch",
  "classics/rivet",
  "classics/sage",
  "helpers/biggie",
  "helpers/bubs",
  "helpers/echo",
  "helpers/errand",
  "helpers/patch",
  "helpers/scout",
  "helpers/snooze",
  "helpers/spark",
  "helpers/stack",
  "helpers/tock",
  "bitty-bots/bearing",
  "bitty-bots/big-red",
  "bitty-bots/brew",
  "bitty-bots/combo",
  "bitty-bots/dot",
  "bitty-bots/floppy",
  "bitty-bots/hoot",
  "bitty-bots/juice",
  "bitty-bots/memo",
  "bitty-bots/octo",
  "bitty-bots/ping",
  "bitty-bots/quack",
  "bitty-bots/snap",
  "bitty-bots/swoop",
  "bitty-bots/toasty",
  "bitty-bots/walkie",
  "pocket-curios/crumb",
  "pocket-curios/doodle",
  "pocket-curios/drizzle",
  "pocket-curios/fable",
  "pocket-curios/flick",
  "pocket-curios/glint",
  "pocket-curios/locket",
  "pocket-curios/miso",
  "pocket-curios/nori",
  "pocket-curios/pebble",
  "pocket-curios/pippa",
  "pocket-curios/pogo",
  "pocket-curios/quill",
  "pocket-curios/riff",
  "pocket-curios/skipper",
  "pocket-curios/spindle",
  "pocket-curios/sprig",
  "pocket-curios/tally",
  "pocket-curios/tether",
  "pocket-curios/zephyr",
  "hermes/boxy",
  "hermes/capsule",
  "hermes/cloud",
  "hermes/droplet",
  "hermes/hexagon",
  "hermes/nub",
  "hermes/organic",
  "hermes/round",
  "hermes/sun",
  "hermes/triangle",
  "shapes/ball",
  "shapes/bean",
  "shapes/bloom",
  "shapes/clover",
  "shapes/drop",
  "shapes/gem",
  "shapes/heart",
  "shapes/house",
  "shapes/peak",
  "shapes/puff",
  "shapes/splat",
  "shapes/squircle",
  "shapes/tile",
  "shapes/twinkle",
  "thanksgiving/gobble",
  "thanksgiving/maple",
  "thanksgiving/nutmeg",
  "thanksgiving/plenty",
  "thanksgiving/slice",
  "christmas/bauble",
  "christmas/bow",
  "christmas/flurry",
  "christmas/ginger",
  "christmas/spruce",
] as const;
export type AvatarId = (typeof avatarPresetIds)[number];

export type AvatarPreset = {
  readonly id: AvatarId;
  readonly set: AvatarSetId;
  readonly slug: string;
  readonly label: string;
  readonly assetPath: string;
};

export type AvatarSet = {
  readonly id: AvatarSetId;
  readonly label: string;
  readonly labelKey: string;
  readonly items: readonly AvatarPreset[];
};

export const avatarSets: readonly AvatarSet[] = [
  {
    "id": "bits",
    "label": "Bits",
    "labelKey": "avatarSetBits",
    "items": [
      {
        "id": "bits/blok",
        "set": "bits",
        "slug": "blok",
        "label": "Blok",
        "assetPath": "assets/avatars/bits/blok.png"
      },
      {
        "id": "bits/bloom",
        "set": "bits",
        "slug": "bloom",
        "label": "Bloom",
        "assetPath": "assets/avatars/bits/bloom.png"
      },
      {
        "id": "bits/boo",
        "set": "bits",
        "slug": "boo",
        "label": "Boo",
        "assetPath": "assets/avatars/bits/boo.png"
      },
      {
        "id": "bits/bop",
        "set": "bits",
        "slug": "bop",
        "label": "Bop",
        "assetPath": "assets/avatars/bits/bop.png"
      },
      {
        "id": "bits/drip",
        "set": "bits",
        "slug": "drip",
        "label": "Drip",
        "assetPath": "assets/avatars/bits/drip.png"
      },
      {
        "id": "bits/glim",
        "set": "bits",
        "slug": "glim",
        "label": "Glim",
        "assetPath": "assets/avatars/bits/glim.png"
      },
      {
        "id": "bits/hexo",
        "set": "bits",
        "slug": "hexo",
        "label": "Hexo",
        "assetPath": "assets/avatars/bits/hexo.png"
      },
      {
        "id": "bits/puff",
        "set": "bits",
        "slug": "puff",
        "label": "Puff",
        "assetPath": "assets/avatars/bits/puff.png"
      },
      {
        "id": "bits/tic",
        "set": "bits",
        "slug": "tic",
        "label": "Tic",
        "assetPath": "assets/avatars/bits/tic.png"
      },
      {
        "id": "bits/wedge",
        "set": "bits",
        "slug": "wedge",
        "label": "Wedge",
        "assetPath": "assets/avatars/bits/wedge.png"
      }
    ]
  },
  {
    "id": "classics",
    "label": "Classics",
    "labelKey": "avatarSetClassics",
    "items": [
      {
        "id": "classics/aeria",
        "set": "classics",
        "slug": "aeria",
        "label": "Aeria",
        "assetPath": "assets/avatars/classics/aeria.png"
      },
      {
        "id": "classics/biscuit",
        "set": "classics",
        "slug": "biscuit",
        "label": "Biscuit",
        "assetPath": "assets/avatars/classics/biscuit.png"
      },
      {
        "id": "classics/bolt",
        "set": "classics",
        "slug": "bolt",
        "label": "Bolt",
        "assetPath": "assets/avatars/classics/bolt.png"
      },
      {
        "id": "classics/cindy",
        "set": "classics",
        "slug": "cindy",
        "label": "Cindy",
        "assetPath": "assets/avatars/classics/cindy.png"
      },
      {
        "id": "classics/ember",
        "set": "classics",
        "slug": "ember",
        "label": "Ember",
        "assetPath": "assets/avatars/classics/ember.png"
      },
      {
        "id": "classics/inky",
        "set": "classics",
        "slug": "inky",
        "label": "Inky",
        "assetPath": "assets/avatars/classics/inky.png"
      },
      {
        "id": "classics/kit",
        "set": "classics",
        "slug": "kit",
        "label": "Kit",
        "assetPath": "assets/avatars/classics/kit.png"
      },
      {
        "id": "classics/miso",
        "set": "classics",
        "slug": "miso",
        "label": "Miso",
        "assetPath": "assets/avatars/classics/miso.png"
      },
      {
        "id": "classics/pinch",
        "set": "classics",
        "slug": "pinch",
        "label": "Pinch",
        "assetPath": "assets/avatars/classics/pinch.png"
      },
      {
        "id": "classics/rivet",
        "set": "classics",
        "slug": "rivet",
        "label": "Rivet",
        "assetPath": "assets/avatars/classics/rivet.png"
      },
      {
        "id": "classics/sage",
        "set": "classics",
        "slug": "sage",
        "label": "Sage",
        "assetPath": "assets/avatars/classics/sage.png"
      }
    ]
  },
  {
    "id": "helpers",
    "label": "Helpers",
    "labelKey": "avatarSetHelpers",
    "items": [
      {
        "id": "helpers/biggie",
        "set": "helpers",
        "slug": "biggie",
        "label": "Biggie",
        "assetPath": "assets/avatars/helpers/biggie.png"
      },
      {
        "id": "helpers/bubs",
        "set": "helpers",
        "slug": "bubs",
        "label": "Bubs",
        "assetPath": "assets/avatars/helpers/bubs.png"
      },
      {
        "id": "helpers/echo",
        "set": "helpers",
        "slug": "echo",
        "label": "Echo",
        "assetPath": "assets/avatars/helpers/echo.png"
      },
      {
        "id": "helpers/errand",
        "set": "helpers",
        "slug": "errand",
        "label": "Errand",
        "assetPath": "assets/avatars/helpers/errand.png"
      },
      {
        "id": "helpers/patch",
        "set": "helpers",
        "slug": "patch",
        "label": "Patch",
        "assetPath": "assets/avatars/helpers/patch.png"
      },
      {
        "id": "helpers/scout",
        "set": "helpers",
        "slug": "scout",
        "label": "Scout",
        "assetPath": "assets/avatars/helpers/scout.png"
      },
      {
        "id": "helpers/snooze",
        "set": "helpers",
        "slug": "snooze",
        "label": "Snooze",
        "assetPath": "assets/avatars/helpers/snooze.png"
      },
      {
        "id": "helpers/spark",
        "set": "helpers",
        "slug": "spark",
        "label": "Spark",
        "assetPath": "assets/avatars/helpers/spark.png"
      },
      {
        "id": "helpers/stack",
        "set": "helpers",
        "slug": "stack",
        "label": "Stack",
        "assetPath": "assets/avatars/helpers/stack.png"
      },
      {
        "id": "helpers/tock",
        "set": "helpers",
        "slug": "tock",
        "label": "Tock",
        "assetPath": "assets/avatars/helpers/tock.png"
      }
    ]
  },
  {
    "id": "bitty-bots",
    "label": "Bitty Bots",
    "labelKey": "avatarSetBittyBots",
    "items": [
      {
        "id": "bitty-bots/bearing",
        "set": "bitty-bots",
        "slug": "bearing",
        "label": "Bearing",
        "assetPath": "assets/avatars/bitty-bots/bearing.png"
      },
      {
        "id": "bitty-bots/big-red",
        "set": "bitty-bots",
        "slug": "big-red",
        "label": "Big Red",
        "assetPath": "assets/avatars/bitty-bots/big-red.png"
      },
      {
        "id": "bitty-bots/brew",
        "set": "bitty-bots",
        "slug": "brew",
        "label": "Brew",
        "assetPath": "assets/avatars/bitty-bots/brew.png"
      },
      {
        "id": "bitty-bots/combo",
        "set": "bitty-bots",
        "slug": "combo",
        "label": "Combo",
        "assetPath": "assets/avatars/bitty-bots/combo.png"
      },
      {
        "id": "bitty-bots/dot",
        "set": "bitty-bots",
        "slug": "dot",
        "label": "Dot",
        "assetPath": "assets/avatars/bitty-bots/dot.png"
      },
      {
        "id": "bitty-bots/floppy",
        "set": "bitty-bots",
        "slug": "floppy",
        "label": "Floppy",
        "assetPath": "assets/avatars/bitty-bots/floppy.png"
      },
      {
        "id": "bitty-bots/hoot",
        "set": "bitty-bots",
        "slug": "hoot",
        "label": "Hoot",
        "assetPath": "assets/avatars/bitty-bots/hoot.png"
      },
      {
        "id": "bitty-bots/juice",
        "set": "bitty-bots",
        "slug": "juice",
        "label": "Juice",
        "assetPath": "assets/avatars/bitty-bots/juice.png"
      },
      {
        "id": "bitty-bots/memo",
        "set": "bitty-bots",
        "slug": "memo",
        "label": "Memo",
        "assetPath": "assets/avatars/bitty-bots/memo.png"
      },
      {
        "id": "bitty-bots/octo",
        "set": "bitty-bots",
        "slug": "octo",
        "label": "Octo",
        "assetPath": "assets/avatars/bitty-bots/octo.png"
      },
      {
        "id": "bitty-bots/ping",
        "set": "bitty-bots",
        "slug": "ping",
        "label": "Ping",
        "assetPath": "assets/avatars/bitty-bots/ping.png"
      },
      {
        "id": "bitty-bots/quack",
        "set": "bitty-bots",
        "slug": "quack",
        "label": "Quack",
        "assetPath": "assets/avatars/bitty-bots/quack.png"
      },
      {
        "id": "bitty-bots/snap",
        "set": "bitty-bots",
        "slug": "snap",
        "label": "Snap",
        "assetPath": "assets/avatars/bitty-bots/snap.png"
      },
      {
        "id": "bitty-bots/swoop",
        "set": "bitty-bots",
        "slug": "swoop",
        "label": "Swoop",
        "assetPath": "assets/avatars/bitty-bots/swoop.png"
      },
      {
        "id": "bitty-bots/toasty",
        "set": "bitty-bots",
        "slug": "toasty",
        "label": "Toasty",
        "assetPath": "assets/avatars/bitty-bots/toasty.png"
      },
      {
        "id": "bitty-bots/walkie",
        "set": "bitty-bots",
        "slug": "walkie",
        "label": "Walkie",
        "assetPath": "assets/avatars/bitty-bots/walkie.png"
      }
    ]
  },
  {
    "id": "pocket-curios",
    "label": "Pocket Curios",
    "labelKey": "avatarSetPocketCurios",
    "items": [
      {
        "id": "pocket-curios/crumb",
        "set": "pocket-curios",
        "slug": "crumb",
        "label": "Crumb",
        "assetPath": "assets/avatars/pocket-curios/crumb.png"
      },
      {
        "id": "pocket-curios/doodle",
        "set": "pocket-curios",
        "slug": "doodle",
        "label": "Doodle",
        "assetPath": "assets/avatars/pocket-curios/doodle.png"
      },
      {
        "id": "pocket-curios/drizzle",
        "set": "pocket-curios",
        "slug": "drizzle",
        "label": "Drizzle",
        "assetPath": "assets/avatars/pocket-curios/drizzle.png"
      },
      {
        "id": "pocket-curios/fable",
        "set": "pocket-curios",
        "slug": "fable",
        "label": "Fable",
        "assetPath": "assets/avatars/pocket-curios/fable.png"
      },
      {
        "id": "pocket-curios/flick",
        "set": "pocket-curios",
        "slug": "flick",
        "label": "Flick",
        "assetPath": "assets/avatars/pocket-curios/flick.png"
      },
      {
        "id": "pocket-curios/glint",
        "set": "pocket-curios",
        "slug": "glint",
        "label": "Glint",
        "assetPath": "assets/avatars/pocket-curios/glint.png"
      },
      {
        "id": "pocket-curios/locket",
        "set": "pocket-curios",
        "slug": "locket",
        "label": "Locket",
        "assetPath": "assets/avatars/pocket-curios/locket.png"
      },
      {
        "id": "pocket-curios/miso",
        "set": "pocket-curios",
        "slug": "miso",
        "label": "Miso",
        "assetPath": "assets/avatars/pocket-curios/miso.png"
      },
      {
        "id": "pocket-curios/nori",
        "set": "pocket-curios",
        "slug": "nori",
        "label": "Nori",
        "assetPath": "assets/avatars/pocket-curios/nori.png"
      },
      {
        "id": "pocket-curios/pebble",
        "set": "pocket-curios",
        "slug": "pebble",
        "label": "Pebble",
        "assetPath": "assets/avatars/pocket-curios/pebble.png"
      },
      {
        "id": "pocket-curios/pippa",
        "set": "pocket-curios",
        "slug": "pippa",
        "label": "Pippa",
        "assetPath": "assets/avatars/pocket-curios/pippa.png"
      },
      {
        "id": "pocket-curios/pogo",
        "set": "pocket-curios",
        "slug": "pogo",
        "label": "Pogo",
        "assetPath": "assets/avatars/pocket-curios/pogo.png"
      },
      {
        "id": "pocket-curios/quill",
        "set": "pocket-curios",
        "slug": "quill",
        "label": "Quill",
        "assetPath": "assets/avatars/pocket-curios/quill.png"
      },
      {
        "id": "pocket-curios/riff",
        "set": "pocket-curios",
        "slug": "riff",
        "label": "Riff",
        "assetPath": "assets/avatars/pocket-curios/riff.png"
      },
      {
        "id": "pocket-curios/skipper",
        "set": "pocket-curios",
        "slug": "skipper",
        "label": "Skipper",
        "assetPath": "assets/avatars/pocket-curios/skipper.png"
      },
      {
        "id": "pocket-curios/spindle",
        "set": "pocket-curios",
        "slug": "spindle",
        "label": "Spindle",
        "assetPath": "assets/avatars/pocket-curios/spindle.png"
      },
      {
        "id": "pocket-curios/sprig",
        "set": "pocket-curios",
        "slug": "sprig",
        "label": "Sprig",
        "assetPath": "assets/avatars/pocket-curios/sprig.png"
      },
      {
        "id": "pocket-curios/tally",
        "set": "pocket-curios",
        "slug": "tally",
        "label": "Tally",
        "assetPath": "assets/avatars/pocket-curios/tally.png"
      },
      {
        "id": "pocket-curios/tether",
        "set": "pocket-curios",
        "slug": "tether",
        "label": "Tether",
        "assetPath": "assets/avatars/pocket-curios/tether.png"
      },
      {
        "id": "pocket-curios/zephyr",
        "set": "pocket-curios",
        "slug": "zephyr",
        "label": "Zephyr",
        "assetPath": "assets/avatars/pocket-curios/zephyr.png"
      }
    ]
  },
  {
    "id": "hermes",
    "label": "Hermes",
    "labelKey": "avatarSetHermes",
    "items": [
      {
        "id": "hermes/boxy",
        "set": "hermes",
        "slug": "boxy",
        "label": "Boxy",
        "assetPath": "assets/avatars/hermes/boxy.png"
      },
      {
        "id": "hermes/capsule",
        "set": "hermes",
        "slug": "capsule",
        "label": "Capsule",
        "assetPath": "assets/avatars/hermes/capsule.png"
      },
      {
        "id": "hermes/cloud",
        "set": "hermes",
        "slug": "cloud",
        "label": "Cloud",
        "assetPath": "assets/avatars/hermes/cloud.png"
      },
      {
        "id": "hermes/droplet",
        "set": "hermes",
        "slug": "droplet",
        "label": "Droplet",
        "assetPath": "assets/avatars/hermes/droplet.png"
      },
      {
        "id": "hermes/hexagon",
        "set": "hermes",
        "slug": "hexagon",
        "label": "Hexagon",
        "assetPath": "assets/avatars/hermes/hexagon.png"
      },
      {
        "id": "hermes/nub",
        "set": "hermes",
        "slug": "nub",
        "label": "Nub",
        "assetPath": "assets/avatars/hermes/nub.png"
      },
      {
        "id": "hermes/organic",
        "set": "hermes",
        "slug": "organic",
        "label": "Organic",
        "assetPath": "assets/avatars/hermes/organic.png"
      },
      {
        "id": "hermes/round",
        "set": "hermes",
        "slug": "round",
        "label": "Round",
        "assetPath": "assets/avatars/hermes/round.png"
      },
      {
        "id": "hermes/sun",
        "set": "hermes",
        "slug": "sun",
        "label": "Sun",
        "assetPath": "assets/avatars/hermes/sun.png"
      },
      {
        "id": "hermes/triangle",
        "set": "hermes",
        "slug": "triangle",
        "label": "Triangle",
        "assetPath": "assets/avatars/hermes/triangle.png"
      }
    ]
  },
  {
    "id": "shapes",
    "label": "Shapes",
    "labelKey": "avatarSetShapes",
    "items": [
      {
        "id": "shapes/ball",
        "set": "shapes",
        "slug": "ball",
        "label": "Ball",
        "assetPath": "assets/avatars/shapes/ball.png"
      },
      {
        "id": "shapes/bean",
        "set": "shapes",
        "slug": "bean",
        "label": "Bean",
        "assetPath": "assets/avatars/shapes/bean.png"
      },
      {
        "id": "shapes/bloom",
        "set": "shapes",
        "slug": "bloom",
        "label": "Bloom",
        "assetPath": "assets/avatars/shapes/bloom.png"
      },
      {
        "id": "shapes/clover",
        "set": "shapes",
        "slug": "clover",
        "label": "Clover",
        "assetPath": "assets/avatars/shapes/clover.png"
      },
      {
        "id": "shapes/drop",
        "set": "shapes",
        "slug": "drop",
        "label": "Drop",
        "assetPath": "assets/avatars/shapes/drop.png"
      },
      {
        "id": "shapes/gem",
        "set": "shapes",
        "slug": "gem",
        "label": "Gem",
        "assetPath": "assets/avatars/shapes/gem.png"
      },
      {
        "id": "shapes/heart",
        "set": "shapes",
        "slug": "heart",
        "label": "Heart",
        "assetPath": "assets/avatars/shapes/heart.png"
      },
      {
        "id": "shapes/house",
        "set": "shapes",
        "slug": "house",
        "label": "House",
        "assetPath": "assets/avatars/shapes/house.png"
      },
      {
        "id": "shapes/peak",
        "set": "shapes",
        "slug": "peak",
        "label": "Peak",
        "assetPath": "assets/avatars/shapes/peak.png"
      },
      {
        "id": "shapes/puff",
        "set": "shapes",
        "slug": "puff",
        "label": "Puff",
        "assetPath": "assets/avatars/shapes/puff.png"
      },
      {
        "id": "shapes/splat",
        "set": "shapes",
        "slug": "splat",
        "label": "Splat",
        "assetPath": "assets/avatars/shapes/splat.png"
      },
      {
        "id": "shapes/squircle",
        "set": "shapes",
        "slug": "squircle",
        "label": "Squircle",
        "assetPath": "assets/avatars/shapes/squircle.png"
      },
      {
        "id": "shapes/tile",
        "set": "shapes",
        "slug": "tile",
        "label": "Tile",
        "assetPath": "assets/avatars/shapes/tile.png"
      },
      {
        "id": "shapes/twinkle",
        "set": "shapes",
        "slug": "twinkle",
        "label": "Twinkle",
        "assetPath": "assets/avatars/shapes/twinkle.png"
      }
    ]
  },
  {
    "id": "thanksgiving",
    "label": "Thanksgiving",
    "labelKey": "avatarSetThanksgiving",
    "items": [
      {
        "id": "thanksgiving/gobble",
        "set": "thanksgiving",
        "slug": "gobble",
        "label": "Gobble",
        "assetPath": "assets/avatars/thanksgiving/gobble.png"
      },
      {
        "id": "thanksgiving/maple",
        "set": "thanksgiving",
        "slug": "maple",
        "label": "Maple",
        "assetPath": "assets/avatars/thanksgiving/maple.png"
      },
      {
        "id": "thanksgiving/nutmeg",
        "set": "thanksgiving",
        "slug": "nutmeg",
        "label": "Nutmeg",
        "assetPath": "assets/avatars/thanksgiving/nutmeg.png"
      },
      {
        "id": "thanksgiving/plenty",
        "set": "thanksgiving",
        "slug": "plenty",
        "label": "Plenty",
        "assetPath": "assets/avatars/thanksgiving/plenty.png"
      },
      {
        "id": "thanksgiving/slice",
        "set": "thanksgiving",
        "slug": "slice",
        "label": "Slice",
        "assetPath": "assets/avatars/thanksgiving/slice.png"
      }
    ]
  },
  {
    "id": "christmas",
    "label": "Christmas",
    "labelKey": "avatarSetChristmas",
    "items": [
      {
        "id": "christmas/bauble",
        "set": "christmas",
        "slug": "bauble",
        "label": "Bauble",
        "assetPath": "assets/avatars/christmas/bauble.png"
      },
      {
        "id": "christmas/bow",
        "set": "christmas",
        "slug": "bow",
        "label": "Bow",
        "assetPath": "assets/avatars/christmas/bow.png"
      },
      {
        "id": "christmas/flurry",
        "set": "christmas",
        "slug": "flurry",
        "label": "Flurry",
        "assetPath": "assets/avatars/christmas/flurry.png"
      },
      {
        "id": "christmas/ginger",
        "set": "christmas",
        "slug": "ginger",
        "label": "Ginger",
        "assetPath": "assets/avatars/christmas/ginger.png"
      },
      {
        "id": "christmas/spruce",
        "set": "christmas",
        "slug": "spruce",
        "label": "Spruce",
        "assetPath": "assets/avatars/christmas/spruce.png"
      }
    ]
  }
] as const;

export const avatarPresets: readonly AvatarPreset[] = avatarSets.flatMap((set) => set.items);

export const avatarPresetById: ReadonlyMap<AvatarId, AvatarPreset> = new Map(
  avatarPresets.map((preset) => [preset.id, preset]),
);

const avatarIdSet: ReadonlySet<string> = new Set(avatarPresetIds);

export function isAvatarId(value: unknown): value is AvatarId {
  return typeof value === "string" && avatarIdSet.has(value);
}
