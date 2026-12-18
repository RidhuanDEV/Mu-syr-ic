package com.musyric.audio

import androidx.core.content.FileProvider

/** Dedicated FileProvider subclass scoped strictly to cache/updates/ so it never collides with Tauri's FileProvider. */
class MusyricUpdateFileProvider : FileProvider()
