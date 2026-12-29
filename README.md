<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="references/GamenoteBannerDarkMode.png">
    <img src="references/GamenoteBannerLightMode.png" width="305" alt="Gamenote">
  </picture>
</div>

<h2 align="center">Gamenote API</h2>

<p align="center">The shared game catalog for Gamenote on the web and iOS.</p>

<p align="center">
  <a href="https://gamenote.eu">Web app</a> ·
  <a href="https://github.com/MarioBarisa/GamenoteMobile">iOS app</a> ·
  <a href="mailto:mario@barisa.me">Feedback</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22+">
  <img src="https://img.shields.io/badge/Vercel-000000?logo=vercel" alt="Vercel">
  <img src="https://img.shields.io/badge/IGDB-6441A5?logo=twitch&logoColor=white" alt="IGDB">
</p>

## From a title to a library entry

When you search for a game, open its page or add it to your library, Gamenote API brings together the details from [IGDB](https://www.igdb.com/). Both apps use the same game IDs, so a title has the same cover, release date and platforms wherever you find it.

- **[Gamenote for the web](https://github.com/MarioBarisa/Gamenote)** uses the catalog for search, game pages and shared libraries. During a Steam or PlayStation import, it also helps match titles to games.
- **[Gamenote for iOS](https://github.com/MarioBarisa/GamenoteMobile)** uses the hosted catalog for search, previews, screenshots and browsing a series. The app can also connect to IGDB directly in local mode.

The API can also suggest similar games, compare estimated completion times and look up co-op options across platforms. Your own playtime, notes and ratings stay in your library.

## How it fits together

```mermaid
flowchart LR
    Web[Gamenote Web] --> Netlify[Netlify proxy]
    Netlify --> API[Gamenote API on Vercel]
    iOS[Gamenote for iOS] -->|Hosted catalog| API
    API -->|Game data| IGDB[IGDB]
    API -->|Access token| Twitch[Twitch OAuth]
```

The API reuses recent results and shares identical requests, so opening the same game again can skip a trip to IGDB.

[API reference](API.md) · [Setup, testing and operations](OPERATIONS.md)

## License

[PolyForm Noncommercial 1.0.0](LICENSE) covers the code. You may fork, modify, and self-host it for noncommercial use. Include the license or its URL and the required copyright notice when sharing copies.

## Copyright

**Brand and artwork** are excluded from the [code license](LICENSE). Mario Bariša reserves all rights to the Gamenote name, logo, Lea mascot, and original graphics. Derivative projects must use a different name and their own artwork. Third-party licenses still apply.

Copyright © 2026–2027 Mario Bariša

<p align="center">
  <img src="references/lea-wishlist.webp" width="138" alt="Lea holding a pixel heart">
</p>
