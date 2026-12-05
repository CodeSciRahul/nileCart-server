import test from "node:test";
import assert from "node:assert/strict";
import {
  formatBannerForDashboard,
  formatBannerForPublic,
  formatHomeSectionForDashboard,
  formatHomeSectionForPublic,
} from "../src/utils/helpers/storedImageHelpers.js";
import * as HomeService from "../src/services/home.service.js";
import * as BannerService from "../src/services/banner.service.js";
import { HomeSection } from "../src/repositories/homeSection.repository.js";
import { Banner } from "../src/repositories/banner.repository.js";

test("storedImageHelpers: formats Banner image and mobileImage with backward-compatible public fallback", () => {
  const withBoth = {
    _id: "b1",
    title: "Summer Drop",
    type: "hero",
    image: { url: "https://cdn.example.com/web-hero.jpg", key: "banners/web.jpg" },
    mobileImage: { url: "https://cdn.example.com/mobile-hero.jpg", key: "banners/mob.jpg" },
    ctaLink: "/shop/summer",
    displayOrder: 1,
  };

  const pubBoth = formatBannerForPublic(withBoth);
  assert.equal(pubBoth.image, "https://cdn.example.com/web-hero.jpg");
  assert.equal(pubBoth.mobileImage, "https://cdn.example.com/mobile-hero.jpg");

  const dashBoth = formatBannerForDashboard(withBoth);
  assert.deepEqual(dashBoth.image, { url: "https://cdn.example.com/web-hero.jpg", key: "banners/web.jpg" });
  assert.deepEqual(dashBoth.mobileImage, { url: "https://cdn.example.com/mobile-hero.jpg", key: "banners/mob.jpg" });

  const webOnly = {
    _id: "b2",
    title: "Legacy Hero",
    image: "https://cdn.example.com/legacy-hero.jpg",
  };
  const pubLegacy = formatBannerForPublic(webOnly);
  assert.equal(pubLegacy.image, "https://cdn.example.com/legacy-hero.jpg");
  assert.equal(pubLegacy.mobileImage, "https://cdn.example.com/legacy-hero.jpg");

  const dashLegacy = formatBannerForDashboard(webOnly);
  assert.equal(dashLegacy.mobileImage, null);
});

test("storedImageHelpers: formats HomeSection and items mobileImage independently for dashboard and public API", () => {
  const sectionDoc = {
    _id: "s1",
    key: "special-offers",
    type: "special_offers",
    title: "SPECIAL OFFER",
    image: { url: "https://cdn.example.com/section-web.jpg", key: "marketing/s-web.jpg" },
    mobileImage: { url: "https://cdn.example.com/section-mob.jpg", key: "marketing/s-mob.jpg" },
    items: [
      {
        _id: "i1",
        caption: "Card 1",
        image: { url: "https://cdn.example.com/card1-web.jpg", key: "marketing/c1-web.jpg" },
        mobileImage: { url: "https://cdn.example.com/card1-mob.jpg", key: "marketing/c1-mob.jpg" },
      },
      {
        _id: "i2",
        caption: "Card 2 (Legacy)",
        image: { url: "https://cdn.example.com/card2-web.jpg" },
      },
    ],
  };

  const dash = formatHomeSectionForDashboard(sectionDoc);
  assert.deepEqual(dash.image, { url: "https://cdn.example.com/section-web.jpg", key: "marketing/s-web.jpg" });
  assert.deepEqual(dash.mobileImage, { url: "https://cdn.example.com/section-mob.jpg", key: "marketing/s-mob.jpg" });
  assert.deepEqual(dash.items[0].mobileImage, { url: "https://cdn.example.com/card1-mob.jpg", key: "marketing/c1-mob.jpg" });
  assert.equal(dash.items[1].mobileImage, null);

  const pub = formatHomeSectionForPublic(sectionDoc);
  assert.equal(pub.image, "https://cdn.example.com/section-web.jpg");
  assert.equal(pub.mobileImage, "https://cdn.example.com/section-mob.jpg");
  assert.equal(pub.items[0].image, "https://cdn.example.com/card1-web.jpg");
  assert.equal(pub.items[0].mobileImage, "https://cdn.example.com/card1-mob.jpg");
  assert.equal(pub.items[1].image, "https://cdn.example.com/card2-web.jpg");
  assert.equal(pub.items[1].mobileImage, null);
});

test("HomeService: independent create, partial update, and removal of website and mobile images", async () => {
  const origFindOne = HomeSection.findOne;
  const origCreate = HomeSection.create;
  const origFindById = HomeSection.findById;

  let storedSection = null;
  HomeSection.findOne = async () => null;
  HomeSection.create = async (payload) => {
    storedSection = {
      ...payload,
      _id: "sec-123",
      save: async function save() {
        return this;
      },
    };
    return storedSection;
  };
  HomeSection.findById = async () => storedSection;

  try {
    const created = await HomeService.createHomeSection({
      key: "bestsellers-banner",
      type: "promotional_campaign",
      title: "Best Sellers",
      image: { url: "https://cdn.example.com/bs-web.jpg", key: "marketing/bs-web.jpg" },
      mobileImage: { url: "https://cdn.example.com/bs-mob.jpg", key: "marketing/bs-mob.jpg" },
      items: [
        {
          caption: "Tile 1",
          image: { url: "https://cdn.example.com/t1-web.jpg", key: "marketing/t1-web.jpg" },
          mobileImage: { url: "https://cdn.example.com/t1-mob.jpg", key: "marketing/t1-mob.jpg" },
        },
      ],
    });

    assert.equal(created.__status, 201);
    assert.equal(created.section.image.url, "https://cdn.example.com/bs-web.jpg");
    assert.equal(created.section.mobileImage.url, "https://cdn.example.com/bs-mob.jpg");
    assert.equal(created.section.items[0].mobileImage.url, "https://cdn.example.com/t1-mob.jpg");

    // Update mobileImage only — website image must remain untouched
    const updatedMobOnly = await HomeService.updateHomeSection("sec-123", {
      mobileImage: { url: "https://cdn.example.com/bs-mob-v2.jpg", key: "marketing/bs-mob-v2.jpg" },
    });
    assert.equal(updatedMobOnly.section.image.url, "https://cdn.example.com/bs-web.jpg");
    assert.equal(updatedMobOnly.section.mobileImage.url, "https://cdn.example.com/bs-mob-v2.jpg");

    // Clear mobileImage independently — website image must remain untouched
    const clearedMob = await HomeService.updateHomeSection("sec-123", {
      mobileImage: null,
    });
    assert.equal(clearedMob.section.image.url, "https://cdn.example.com/bs-web.jpg");
    assert.equal(clearedMob.section.mobileImage, null);

    // Update website image only — mobileImage stays null
    const updatedWebOnly = await HomeService.updateHomeSection("sec-123", {
      image: { url: "https://cdn.example.com/bs-web-v2.jpg", key: "marketing/bs-web-v2.jpg" },
    });
    assert.equal(updatedWebOnly.section.image.url, "https://cdn.example.com/bs-web-v2.jpg");
    assert.equal(updatedWebOnly.section.mobileImage, null);
  } finally {
    HomeSection.findOne = origFindOne;
    HomeSection.create = origCreate;
    HomeSection.findById = origFindById;
  }
});

test("BannerService: preserves metadata and updates/clears mobileImage independently of website image", async () => {
  const origCreate = Banner.create;
  const origFindById = Banner.findById;

  let storedBanner = null;
  Banner.create = async (payload) => {
    storedBanner = {
      ...payload,
      _id: "ban-123",
      save: async function save() {
        return this;
      },
    };
    return storedBanner;
  };
  Banner.findById = async () => storedBanner;

  try {
    const created = await BannerService.createBanner({
      title: "Winter Hero",
      description: "Hero desc",
      type: "hero",
      image: { url: "https://cdn.example.com/hero-web.jpg", key: "banners/web.jpg" },
      mobileImage: { url: "https://cdn.example.com/hero-mob.jpg", key: "banners/mob.jpg" },
      ctaLink: "/shop/winter",
      displayOrder: 5,
      priority: 10,
      isActive: true,
    });

    assert.equal(created.__status, 201);
    assert.equal(created.banner.image.url, "https://cdn.example.com/hero-web.jpg");
    assert.equal(created.banner.mobileImage.url, "https://cdn.example.com/hero-mob.jpg");
    assert.equal(created.banner.ctaLink, "/shop/winter");
    assert.equal(created.banner.displayOrder, 5);

    // Remove mobileImage while preserving website image and metadata
    const cleared = await BannerService.updateBanner("ban-123", {
      mobileImage: null,
    });
    assert.equal(cleared.banner.image.url, "https://cdn.example.com/hero-web.jpg");
    assert.equal(cleared.banner.mobileImage, null);
    assert.equal(cleared.banner.ctaLink, "/shop/winter");
    assert.equal(cleared.banner.displayOrder, 5);
    assert.equal(cleared.banner.isActive, true);

    // Attempting to clear required website image throws validation error
    await assert.rejects(
      async () => BannerService.updateBanner("ban-123", { image: null }),
      /Website banner image is required/
    );
  } finally {
    Banner.create = origCreate;
    Banner.findById = origFindById;
  }
});

