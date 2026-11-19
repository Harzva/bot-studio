# Bot Studio avatar material packs

The Clay and Felt packs contain the same 77 existing character designs in two WebP sizes. They use a gzip-compressed `openbot.skin-pack/1.1` manifest with embedded raster data. Bot Studio's skin market verifies each official archive against its release size and SHA-256 before installation. The core provides the default and vector avatars.

These files repackage the source assets from commit `3842a1da26e094aa7f77b99b44e77adc426f3ae1` under `renderer/assets/skin-materials/{clay,felt}` without altering any WebP bytes. Preserve existing artwork, mascot and brand notices from the source tree when distributing. The Bot Studio official family is identified as CC BY 4.0 by the shipped skin registry. Third-party characters and trademarks retain their original attribution and rights. See [Bot Studio brand](../../docs/brand.md) and [third-party notices](../../THIRD_PARTY_LICENSES.txt).

To reproduce archives, extract the two source directories at the commit above and run `node plugins/skin-materials/build.cjs <material-directory> <output-directory>` from the repository root. Compare the emitted pins with `src/skin-material-packs-catalog.json`. Publish the exact pinned archives as release assets or select the corresponding local archive in the Skin Market.
