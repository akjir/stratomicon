// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

package dev.stratomicon.app

import android.app.Activity
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileOutputStream
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Arrays
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class CredentialLookupArgs {
  var service: String = ""
  var namespace: String = ""
  var account: String = ""
}

@InvokeArg
class CredentialStoreArgs {
  var service: String = ""
  var namespace: String = ""
  var account: String = ""
  var secret: String = ""
}

@TauriPlugin
class CredentialStorePlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    private const val AAD_DOMAIN = "stratomicon-android-cred-v1"
    private const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val CIPHER_TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_IV_BYTES = 12
    private const val GCM_TAG_BITS = 128
    private const val KEY_ALIAS = "dev.stratomicon.app.credentials.aes256gcm.v1"
    private const val MAX_BLOB_BYTES = 16_384
    private const val MAX_KEY_COMPONENT_BYTES = 256
    private const val MAX_SECRET_BYTES = 8_192
    private const val RECORD_VERSION: Byte = 1
    private const val STORAGE_SUBDIR = "stratomicon_credentials"
  }

  private val secureRandom = SecureRandom()
  private val storageLock = Any()

  @Command
  fun getSecret(invoke: Invoke) {
    val args = try {
      invoke.parseArgs(CredentialLookupArgs::class.java)
    } catch (_: Exception) {
      resolveError(invoke, "invalid_input", "Invalid credential lookup arguments.")
      return
    }
    if (!isValidKeyTuple(args.service, args.namespace, args.account)) {
      resolveError(invoke, "invalid_input", "Invalid credential identifier.")
      return
    }

    synchronized(storageLock) {
      try {
        val targetFile = resolveEntryFile(args.service, args.namespace, args.account)
        if (!targetFile.exists()) {
          resolveNotFound(invoke)
          return
        }
        if (!targetFile.isFile || targetFile.length() <= 2L || targetFile.length() > MAX_BLOB_BYTES.toLong()) {
          resolveError(invoke, "unavailable", "Stored Android KeyStore credential blob is invalid.")
          return
        }
        val blob = targetFile.readBytes()
        if (blob.size < 2 + GCM_IV_BYTES + 16 || blob[0] != RECORD_VERSION) {
          resolveError(invoke, "unavailable", "Stored Android KeyStore credential header is invalid.")
          return
        }
        val ivLength = blob[1].toInt() and 0xFF
        if (ivLength != GCM_IV_BYTES || blob.size <= 2 + ivLength + 16) {
          resolveError(invoke, "unavailable", "Stored Android KeyStore credential IV is invalid.")
          return
        }
        val iv = blob.copyOfRange(2, 2 + ivLength)
        val ciphertext = blob.copyOfRange(2 + ivLength, blob.size)
        val secretKey = loadExistingSecretKey()
        if (secretKey == null) {
          resolveError(invoke, "unavailable", "Android KeyStore key is missing or invalidated.")
          return
        }
        val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_BITS, iv))
        cipher.updateAAD(buildAssociatedData(args.service, args.namespace, args.account))
        val plaintext = cipher.doFinal(ciphertext)
        try {
          if (plaintext.isEmpty() || plaintext.size > MAX_SECRET_BYTES) {
            resolveError(invoke, "unavailable", "Decrypted credential exceeds allowed bounds.")
            return
          }
          val result = JSObject()
          result.put("status", "ok")
          result.put("secret", String(plaintext, Charsets.UTF_8))
          invoke.resolve(result)
        } finally {
          Arrays.fill(plaintext, 0.toByte())
        }
      } catch (_: Exception) {
        resolveError(invoke, "unavailable", "Android KeyStore failed to decrypt credential.")
      }
    }
  }

  @Command
  fun setSecret(invoke: Invoke) {
    val args = try {
      invoke.parseArgs(CredentialStoreArgs::class.java)
    } catch (_: Exception) {
      resolveError(invoke, "invalid_input", "Invalid credential store arguments.")
      return
    }
    if (!isValidKeyTuple(args.service, args.namespace, args.account)) {
      resolveError(invoke, "invalid_input", "Invalid credential identifier.")
      return
    }
    val plaintext = args.secret.toByteArray(Charsets.UTF_8)
    try {
      if (plaintext.isEmpty() || plaintext.size > MAX_SECRET_BYTES) {
        resolveError(invoke, "invalid_input", "Secret payload is empty or exceeds maximum bounds.")
        return
      }
      synchronized(storageLock) {
        val secretKey = getOrCreateSecretKey()
        val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)
        cipher.updateAAD(buildAssociatedData(args.service, args.namespace, args.account))
        val iv = cipher.iv
        if (iv == null || iv.size != GCM_IV_BYTES) {
          resolveError(invoke, "unavailable", "Android KeyStore returned unexpected GCM IV length.")
          return
        }
        val ciphertext = cipher.doFinal(plaintext)
        val blob = ByteArray(2 + iv.size + ciphertext.size)
        blob[0] = RECORD_VERSION
        blob[1] = iv.size.toByte()
        System.arraycopy(iv, 0, blob, 2, iv.size)
        System.arraycopy(ciphertext, 0, blob, 2 + iv.size, ciphertext.size)
        val targetFile = resolveEntryFile(args.service, args.namespace, args.account)
        writeBlobAtomically(targetFile, blob)
        val result = JSObject()
        result.put("status", "ok")
        invoke.resolve(result)
      }
    } catch (_: Exception) {
      resolveError(invoke, "unavailable", "Android KeyStore failed to store credential.")
    } finally {
      Arrays.fill(plaintext, 0.toByte())
    }
  }

  @Command
  fun deleteSecret(invoke: Invoke) {
    val args = try {
      invoke.parseArgs(CredentialLookupArgs::class.java)
    } catch (_: Exception) {
      resolveError(invoke, "invalid_input", "Invalid credential delete arguments.")
      return
    }
    if (!isValidKeyTuple(args.service, args.namespace, args.account)) {
      resolveError(invoke, "invalid_input", "Invalid credential identifier.")
      return
    }

    synchronized(storageLock) {
      try {
        val targetFile = resolveEntryFile(args.service, args.namespace, args.account)
        val existed = targetFile.exists()
        if (existed && !targetFile.delete()) {
          resolveError(invoke, "unavailable", "Failed to delete Android credential record.")
          return
        }
        val result = JSObject()
        result.put("status", "ok")
        result.put("deleted", existed)
        invoke.resolve(result)
      } catch (_: Exception) {
        resolveError(invoke, "unavailable", "Android KeyStore delete operation failed.")
      }
    }
  }

  private fun isValidKeyTuple(service: String, namespace: String, account: String): Boolean {
    return isValidComponent(service) && isValidComponent(namespace) && isValidComponent(account)
  }

  private fun isValidComponent(value: String): Boolean {
    if (value.isEmpty()) {
      return false
    }
    val bytes = value.toByteArray(Charsets.UTF_8)
    if (bytes.size > MAX_KEY_COMPONENT_BYTES) {
      return false
    }
    for (byte in bytes) {
      if (byte == 0.toByte() || byte == '\n'.code.toByte() || byte == '\r'.code.toByte()) {
        return false
      }
    }
    return true
  }

  private fun buildAssociatedData(service: String, namespace: String, account: String): ByteArray {
    return "$AAD_DOMAIN\u0000$service\u0000$namespace\u0000$account".toByteArray(Charsets.UTF_8)
  }

  private fun resolveStorageDir(): File {
    val dir = File(activity.applicationContext.noBackupFilesDir, STORAGE_SUBDIR)
    if (dir.exists()) {
      if (!dir.isDirectory) {
        throw IllegalStateException("Credential storage path is not a directory.")
      }
    } else if (!dir.mkdirs() && !dir.isDirectory) {
      throw IllegalStateException("Failed to create Android credential storage directory.")
    }
    dir.setReadable(false, false)
    dir.setReadable(true, true)
    dir.setWritable(false, false)
    dir.setWritable(true, true)
    dir.setExecutable(false, false)
    dir.setExecutable(true, true)
    return dir
  }

  private fun resolveEntryFile(service: String, namespace: String, account: String): File {
    val dir = resolveStorageDir()
    val digest = MessageDigest.getInstance("SHA-256")
      .digest(buildAssociatedData(service, namespace, account))
    val fileName = buildString(digest.size * 2 + 4) {
      for (byte in digest) {
        append(String.format("%02x", byte))
      }
      append(".bin")
    }
    val candidate = File(dir, fileName)
    val canonicalDir = dir.canonicalFile
    val canonicalCandidateParent = candidate.canonicalFile.parentFile
    if (canonicalCandidateParent != canonicalDir) {
      throw IllegalStateException("Credential path escaped app private noBackupFilesDir.")
    }
    return candidate
  }

  private fun writeBlobAtomically(targetFile: File, blob: ByteArray) {
    val parent = targetFile.parentFile ?: throw IllegalStateException("Missing credential directory.")
    val nonce = ByteArray(8)
    secureRandom.nextBytes(nonce)
    val suffix = buildString(16) {
      for (byte in nonce) {
        append(String.format("%02x", byte))
      }
    }
    val tempFile = File(parent, "${targetFile.name}.tmp.$suffix")
    try {
      FileOutputStream(tempFile).use { stream ->
        stream.write(blob)
        stream.flush()
        stream.fd.sync()
      }
      tempFile.setReadable(false, false)
      tempFile.setReadable(true, true)
      tempFile.setWritable(false, false)
      tempFile.setWritable(true, true)
      if (!tempFile.renameTo(targetFile)) {
        if (targetFile.exists()) {
          targetFile.delete()
        }
        if (!tempFile.renameTo(targetFile)) {
          throw IllegalStateException("Failed to atomically replace credential blob.")
        }
      }
    } finally {
      if (tempFile.exists()) {
        tempFile.delete()
      }
    }
  }

  private fun loadExistingSecretKey(): SecretKey? {
    val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER)
    keyStore.load(null)
    val entry = keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
    return entry?.secretKey
  }

  private fun getOrCreateSecretKey(): SecretKey {
    val existing = loadExistingSecretKey()
    if (existing != null) {
      return existing
    }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE_PROVIDER)
    val spec = KeyGenParameterSpec.Builder(
      KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .setRandomizedEncryptionRequired(true)
      .build()
    generator.init(spec)
    return generator.generateKey()
  }

  private fun resolveNotFound(invoke: Invoke) {
    val result = JSObject()
    result.put("status", "not_found")
    invoke.resolve(result)
  }

  private fun resolveError(invoke: Invoke, status: String, detail: String) {
    val result = JSObject()
    result.put("status", status)
    result.put("detail", detail.replace('\n', ' ').replace('\r', ' ').take(160))
    invoke.resolve(result)
  }
}
