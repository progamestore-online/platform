-- Player and game state for the Influenca D1 pilot.
-- Shared post IDs in challenge records are opaque references.

CREATE TABLE profiles (
  id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '', look TEXT NOT NULL, npc INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE wardrobe_purchases (
  player TEXT NOT NULL REFERENCES profiles(id), slot TEXT NOT NULL, item INTEGER NOT NULL, price INTEGER NOT NULL,
  PRIMARY KEY(player,slot,item)
);

CREATE TABLE fashion_brands (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL UNIQUE REFERENCES profiles(id), first INTEGER NOT NULL, last INTEGER NOT NULL, style INTEGER NOT NULL, created INTEGER NOT NULL
);

CREATE INDEX brands_by_created ON fashion_brands(created DESC,id DESC);

CREATE TABLE brand_items (
  id TEXT PRIMARY KEY, brand TEXT NOT NULL REFERENCES fashion_brands(id), slot TEXT NOT NULL, design TEXT NOT NULL, created INTEGER NOT NULL,
  retired INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX brand_items_catalog ON brand_items(brand,retired,created DESC,id DESC);

CREATE TABLE collected_brand_items (
  player TEXT NOT NULL REFERENCES profiles(id), item TEXT NOT NULL REFERENCES brand_items(id), created INTEGER NOT NULL, PRIMARY KEY(player,item)
);

CREATE TABLE worn_brand_items (
  player TEXT NOT NULL REFERENCES profiles(id), slot TEXT NOT NULL, item TEXT NOT NULL REFERENCES brand_items(id), PRIMARY KEY(player,slot)
);

CREATE TABLE photo_venues (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL UNIQUE REFERENCES profiles(id), first INTEGER NOT NULL, last INTEGER NOT NULL, design TEXT NOT NULL, created INTEGER NOT NULL
);

CREATE TABLE player_pets (
  player TEXT PRIMARY KEY REFERENCES profiles(id), pet TEXT NOT NULL, revision INTEGER NOT NULL
);

CREATE TABLE outfit_library (
  player TEXT NOT NULL REFERENCES profiles(id), id TEXT NOT NULL, name TEXT NOT NULL,
  look TEXT NOT NULL, preview TEXT, created INTEGER NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(player,id)
);

CREATE TABLE studio_drafts (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES profiles(id),
  created INTEGER NOT NULL, updated INTEGER NOT NULL, recipe TEXT NOT NULL
);

CREATE INDEX studio_drafts_by_owner ON studio_drafts(owner,updated DESC);

CREATE TABLE brief_entries (
  day TEXT NOT NULL, player TEXT NOT NULL REFERENCES profiles(id),
  post TEXT NOT NULL UNIQUE,
  score INTEGER NOT NULL, submitted INTEGER NOT NULL,
  PRIMARY KEY(day, player)
);

CREATE TABLE brief_rewards (
  day TEXT NOT NULL, player TEXT NOT NULL REFERENCES profiles(id),
  post TEXT NOT NULL, score INTEGER NOT NULL, submitted INTEGER NOT NULL,
  PRIMARY KEY(day,player)
);

CREATE INDEX brief_rewards_by_player ON brief_rewards(player);

CREATE TABLE creator_drafts(owner TEXT NOT NULL, category TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,asset TEXT NOT NULL,updated INTEGER NOT NULL,PRIMARY KEY(owner,category,id));

CREATE TABLE character_links(owner TEXT PRIMARY KEY,player TEXT UNIQUE NOT NULL REFERENCES profiles(id),revision INTEGER NOT NULL,snapshot TEXT NOT NULL);
