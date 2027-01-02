plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "ci.gamr.psimalerte"
    compileSdk = 35

    defaultConfig {
        applicationId = "ci.gamr.psimalerte"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    // FCM « data » seulement, initialisé à l'exécution (aucun google-services.json).
    implementation("com.google.firebase:firebase-messaging:24.1.0")

    testImplementation("junit:junit:4.13.2")
    // Les tests JVM n'ont qu'un org.json factice dans android.jar : on fournit le vrai.
    testImplementation("org.json:json:20240303")
}
