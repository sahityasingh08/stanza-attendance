import java.util.Properties

plugins { id("com.android.application") version "9.5.3" }

// The key that signs the app. An update installs over the old app only if it is signed with the same key.
val signing = Properties().apply { file("signing.properties").takeIf { it.exists() }?.inputStream()?.use { load(it) } }

android {
    namespace = "attendance.stanza.tablet"
    compileSdk = 36
    buildToolsVersion = "36.1.0"
    defaultConfig {
        applicationId = "attendance.stanza.tablet"
        minSdk = 26
        targetSdk = 36
        versionCode = 2
        versionName = "1.1"
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
    }
    signingConfigs {
        create("own") {
            if (signing.isEmpty) return@create
            storeFile = file("stanza.keystore")
            storePassword = signing.getProperty("password")
            keyPassword = signing.getProperty("password")
            keyAlias = "stanza"
        }
    }
    buildTypes {
        release { signingConfig = signingConfigs["own"] }
        // For trying the app on a virtual tablet: it can also read recorded pictures instead of the camera.
        debug { signingConfig = signingConfigs["own"] }
    }
    // The same models as the web pages use, plus the three in this folder.
    sourceSets["main"].assets.directories += listOf("../models", "models")
    androidResources {
        noCompress += "onnx"
        ignoreAssetsPattern = "!*.bin:!*.json:!*.txt"
    }
}

dependencies {
    val camera = "1.7.0"
    implementation("androidx.camera:camera-camera2:$camera")
    implementation("androidx.camera:camera-lifecycle:$camera")
    implementation("androidx.camera:camera-view:$camera")
    implementation("androidx.activity:activity:1.13.1")
    implementation("com.microsoft.onnxruntime:onnxruntime-android:1.32.0")
    implementation("com.google.zxing:core:3.6.0")
}
