import com.google.gms.googleservices.GoogleServicesTask
import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import java.io.FileInputStream
import java.security.MessageDigest
import java.util.HexFormat
import java.util.Properties
import java.net.URI
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("com.google.gms.google-services")
}

val keystorePropertiesFile = rootProject.file("keystore.properties")
val keystoreProperties = Properties().apply {
    if (keystorePropertiesFile.exists()) {
        FileInputStream(keystorePropertiesFile).use(::load)
    }
}
// 웹과 네이티브가 같은 프로젝트를 사용해야 로그인·알림이 다른 서버로 전송되지 않습니다.
fun readSettings(file: File): Map<*, *> {
    require(file.isFile) { "config/${file.name} 파일이 필요합니다. README의 Android 앱 설치 절차를 확인하세요." }
    return runCatching { JsonSlurper().parse(file, "UTF-8") as Map<*, *> }
        .getOrElse { error("config/${file.name} JSON 형식을 확인하세요.") }
}

val configDirectory = rootProject.file("../config")
val expenseUi = rootProject.layout.projectDirectory.dir("../web/src/shared/expense-ui")
val categoryPalette = providers.fileContents(expenseUi.file("categoryPalette.json")).asText.get()
val tagLimits = JsonSlurper().parseText(providers.fileContents(expenseUi.file("limits.json")).asText.get()) as Map<*, *>

// 첫 설치용 그림과 비교용 해시를 같은 웹 원본에서 만듭니다.
val startupBundle = layout.buildDirectory.dir("generated/startup")
val prepareStartupArtwork by tasks.registering(Sync::class) {
    val assets = rootProject.file("../web/src/assets")
    val artwork = mapOf(
        "night" to "drawable-nodpi/startup_night.webp",
        "tablet" to "drawable-sw600dp-port-nodpi/startup_night.webp",
        "wide" to "drawable-land-nodpi/startup_night.webp",
        "illustration" to "drawable-nodpi/startup_illustration.webp"
    )
    into(startupBundle)
    for ((name, path) in artwork) {
        from(assets.resolve("startup-$name.webp")) {
            into("res/" + path.substringBefore('/'))
            rename { path.substringAfter('/') }
        }
    }
    from(assets.resolve("fonts/OFL-Jua.txt")) { into("assets/fonts") }
    doLast {
        val sha = MessageDigest.getInstance("SHA-256")
        val hashes = artwork.mapValues { (_, path) ->
            HexFormat.of().formatHex(sha.digest(destinationDir.resolve("res/$path").readBytes()))
        }
        destinationDir.resolve("assets/startup-artwork-v1.json").writeText(JsonOutput.toJson(hashes))
    }
}
tasks.named("preBuild") { dependsOn(prepareStartupArtwork) }

val projectSettings = readSettings(configDirectory.resolve("project.local.json"))
val firebaseWeb = projectSettings["web"] as? Map<*, *> ?: error("Firebase 웹 설정이 필요합니다.")
val firebaseProjectId = projectSettings["projectId"] as? String ?: error("projectId가 필요합니다.")
val projectNumber = firebaseWeb["messagingSenderId"] as? String ?: error("messagingSenderId가 필요합니다.")
val packageName = projectSettings["androidPackageName"] as? String ?: error("androidPackageName이 필요합니다.")
val googleServicesFile = configDirectory.resolve("google-services.json")
val services = readSettings(googleServicesFile)
val info = services["project_info"] as? Map<*, *> ?: error("Firebase Android 프로젝트 정보가 필요합니다.")
require(firebaseProjectId.matches(Regex("[a-z][a-z0-9-]{4,28}[a-z0-9]")) &&
    projectNumber.matches(Regex("[1-9][0-9]{5,19}")) &&
    firebaseWeb["projectId"] == firebaseProjectId && info["project_id"] == firebaseProjectId &&
    info["project_number"] == projectNumber && info["storage_bucket"] == firebaseWeb["storageBucket"] &&
    info["storage_bucket"] in listOf("$firebaseProjectId.firebasestorage.app", "$firebaseProjectId.appspot.com")) {
    "config/project.local.json과 config/google-services.json의 프로젝트와 기본 버킷을 확인하세요."
}
val client = (services["client"] as? List<*>)?.filterIsInstance<Map<*, *>>()?.singleOrNull {
    val clientInfo = it["client_info"] as? Map<*, *>
    (clientInfo?.get("android_client_info") as? Map<*, *>)?.get("package_name") == packageName
} ?: error("설정한 Android 패키지에 해당하는 Firebase 앱을 확인하세요.")
val androidAppId = (client["client_info"] as Map<*, *>)["mobilesdk_app_id"] as? String
val googleWebClientId = (client["oauth_client"] as? List<*>)?.filterIsInstance<Map<*, *>>()
    ?.firstOrNull { it["client_type"] == 3 }?.get("client_id") as? String
val androidApiKey = ((client["api_key"] as? List<*>)?.firstOrNull() as? Map<*, *>)?.get("current_key") as? String
require(androidAppId?.matches(Regex("1:$projectNumber:android:[a-f0-9]+")) == true &&
    googleWebClientId?.matches(Regex("""$projectNumber-[a-z0-9]+\.apps\.googleusercontent\.com""")) == true &&
    androidApiKey?.matches(Regex("AIza[A-Za-z0-9_-]{35}")) == true) {
    "config/google-services.json의 Android 앱 ID, Google 로그인과 API 키를 확인하세요."
}

// 플러그인이 이전 app/google-services.json이나 변형별 파일을 다시 선택하지 않도록 고정합니다.
androidComponents.onVariants { variant ->
    val name = variant.name.replaceFirstChar { it.uppercase() }
    tasks.named<GoogleServicesTask>("process${name}GoogleServices") {
        googleServicesJsonFiles.set(listOf(googleServicesFile))
        googleServicesJsonFiles.disallowChanges()
    }
}

val webEnvironmentVersion = providers.gradleProperty("WEB_ENVIRONMENT_VERSION")
    .orElse(providers.environmentVariable("WEB_ENVIRONMENT_VERSION")).getOrElse("production-v1")
require(webEnvironmentVersion.matches(Regex("[A-Za-z0-9._-]{1,64}")))
val notificationDiagnostics = providers.gradleProperty("notificationDiagnostics")
    .map(String::toBooleanStrict).getOrElse(false)
// 개인 설치는 자신의 공개 저장소를 명시한 경우에만 해당 저장소를 조회합니다.
val updateRepository = providers.gradleProperty("householdUpdateRepository").orNull ?: Properties().apply {
    rootProject.file("local.properties").takeIf { it.isFile }?.inputStream()?.use(::load)
}.getProperty("householdUpdateRepository", "")
require(updateRepository.isEmpty() || updateRepository.matches(Regex("[A-Za-z0-9-]+/[A-Za-z0-9_-][A-Za-z0-9._-]*"))) {
    "householdUpdateRepository에 공개 GitHub 저장소를 OWNER/REPO 형식으로 지정하세요."
}
val firebaseEmulatorE2e = providers.gradleProperty("firebaseE2e")
    .map(String::toBoolean).getOrElse(false)
val firebaseWebEmulatorE2e = providers.gradleProperty("firebaseWebE2e")
    .map(String::toBoolean).getOrElse(false)
require(!firebaseWebEmulatorE2e || firebaseEmulatorE2e) { "Firebase Web E2E requires the isolated Firebase E2E runner" }
val webAppUrl = projectSettings["webAppUrl"] as? String ?: error("webAppUrl이 필요합니다.")
fun validateWebAppUrl(url: String, emulator: Boolean = false) {
    val uri = URI(url)
    require(uri.scheme == "https" && !uri.host.isNullOrBlank() && uri.userInfo == null &&
        uri.fragment == null && uri.query == null && uri.rawPath == "/" &&
        (!emulator || uri.host == "localhost")) {
        "webAppUrl에는 /로 끝나는 HTTPS 주소를 사용하세요. 웹 에뮬레이터는 localhost만 허용합니다."
    }
}
validateWebAppUrl(webAppUrl)
if (packageName == "com.household.account.p$projectNumber") {
    require(webAppUrl == "https://$firebaseProjectId.web.app/") {
        "개인 설치의 웹 주소와 Firebase 프로젝트가 다릅니다."
    }
}
val debugWebAppUrl = if (firebaseWebEmulatorE2e) {
    providers.gradleProperty("WEB_APP_URL").get().also { validateWebAppUrl(it, emulator = true) }
} else webAppUrl

android {
    namespace = "com.household.account"
    compileSdk = 34

    defaultConfig {
        applicationId = packageName
        minSdk = 26
        targetSdk = 34
        versionCode = 90
        versionName = "2.1.10"

        buildConfigField("String", "CATEGORY_PALETTE", JsonOutput.toJson(categoryPalette))
        buildConfigField("int", "MAX_EXPENSE_TAGS", (tagLimits["maxTags"] as Int).toString())
        buildConfigField("int", "MAX_EXPENSE_TAG_LENGTH", (tagLimits["maxTagLength"] as Int).toString())
        buildConfigField("String", "GOOGLE_WEB_CLIENT_ID", "\"$googleWebClientId\"")
        buildConfigField("String", "WEB_ENVIRONMENT_VERSION", "\"$webEnvironmentVersion\"")

        testInstrumentationRunner = if (firebaseEmulatorE2e) {
            "com.household.account.e2e.FirebaseEmulatorTestRunner"
        } else {
            "androidx.test.runner.AndroidJUnitRunner"
        }
        // 기본 기기 검증과 서버까지 연결하는 E2E를 서로 독립적인 실행 대상으로 둡니다.
        testInstrumentationRunnerArguments[
            if (firebaseEmulatorE2e) "annotation" else "notAnnotation"
        ] = "com.household.account.e2e.FirebaseEmulatorE2E"
    }
    sourceSets.getByName("main") {
        res.srcDir(startupBundle.map { it.dir("res") })
        assets.srcDir(startupBundle.map { it.dir("assets") })
    }
    sourceSets.getByName("test").resources.srcDir(rootProject.file("../web/src/__tests__/fixtures/expense-ui"))
    if (updateRepository.isNotEmpty()) {
        sourceSets.getByName("release").manifest.srcFile("src/autoUpdate/AndroidManifest.xml")
    }
    if (firebaseEmulatorE2e) {
        sourceSets.getByName("debug") {
            manifest.srcFile("src/firebaseE2e/AndroidManifest.xml")
            if (firebaseWebEmulatorE2e) {
                res.srcDir("src/firebaseWebE2e/res")
                res.srcDir(layout.buildDirectory.dir("generated/e2eTrust/res"))
            } else {
                res.srcDir("src/firebaseE2e/res")
            }
        }
    }
    buildFeatures {
        buildConfig = true
    }
    signingConfigs {
        if (keystorePropertiesFile.exists()) {
            create("release") {
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["keyPassword"] as String
                storeFile = rootProject.file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["storePassword"] as String
            }
        }
    }

    buildTypes {
        debug {
            buildConfigField("String", "WEB_APP_URL", JsonOutput.toJson(debugWebAppUrl))
            buildConfigField("String", "UPDATE_REPOSITORY", "\"\"")
            buildConfigField("boolean", "NOTIFICATION_DIAGNOSTICS", notificationDiagnostics.toString())
        }
        release {
            buildConfigField("String", "WEB_APP_URL", JsonOutput.toJson(webAppUrl))
            buildConfigField("String", "UPDATE_REPOSITORY", JsonOutput.toJson(updateRepository))
            buildConfigField("boolean", "NOTIFICATION_DIAGNOSTICS", "false")
            isMinifyEnabled = false
            if (keystorePropertiesFile.exists()) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    // Core Android
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.7.0")
    implementation("androidx.webkit:webkit:1.10.0")
    implementation("androidx.credentials:credentials:1.3.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.3.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    implementation("androidx.cardview:cardview:1.0.0")
    implementation("com.google.android.material:material:1.11.0")
    implementation("com.google.android.flexbox:flexbox:3.0.0")

    // Firebase (알림 서비스용)
    implementation(platform("com.google.firebase:firebase-bom:34.16.0"))
    implementation("com.google.firebase:firebase-firestore")
    implementation("com.google.firebase:firebase-messaging")
    implementation("com.google.firebase:firebase-auth")
    implementation("com.google.firebase:firebase-functions")
    implementation("com.google.firebase:firebase-installations")
    implementation("com.google.firebase:firebase-appcheck-playintegrity")

    // Android 결제 수집 Queue의 process 복구·지수 backoff 전송
    implementation("androidx.work:work-runtime-ktx:2.9.0")

    // Coroutines (알림 서비스용)
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.7.3")

    // Testing
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.7.3")
    androidTestImplementation("androidx.test:core-ktx:1.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.7.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
}
