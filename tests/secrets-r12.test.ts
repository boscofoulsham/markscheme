// Twelfth round, review 3.1 and 3.2 (secrets nits of round 11).
// 3.1: a Kafka JAAS login (password="..." in a sasl.jaas.config line, and the KAFKA_SASL_JAAS_CONFIG name) and a Java
// system property that holds a secret (-Djavax.net.ssl.keyStorePassword=..., -Dgpg.passphrase=...) were neither
// hidden nor redacted.
// 3.2: CREDENTIALS_DIRECTORY (systemd: a folder) and COOKIECUTTER_CONFIG (a config file) were redacted whole, although
// they hold paths.
import { describe, expect, it } from "vitest";
import {
  agentEnvironment,
  hasSecretValue,
  hiddenVariableNames,
  isHiddenFromAgent,
  isSecretName,
  isSecretNamedSetting,
  REDACTED,
  redactText,
  secretValues,
} from "../src/secrets.ts";

/** A made-up password with digits and mixed case, as a generated one has. */
const PASSWORD = "S3cr3tPassw0rd";

describe("3.1: Kafka JAAS logins", () => {
  const jaas = (password: string) =>
    `org.apache.kafka.common.security.plain.PlainLoginModule required username="alice" password="${password}";`;

  it("hides JAAS names and redacts their whole value", () => {
    for (const name of [
      "KAFKA_SASL_JAAS_CONFIG",
      "KAFKA_LISTENER_NAME_SASL_SSL_PLAIN_SASL_JAAS_CONFIG",
      "CONNECT_SASL_JAAS_CONFIG",
      "CONNECT_PRODUCER_SASL_JAAS_CONFIG",
      "SPRING_KAFKA_PROPERTIES_SASL_JAAS_CONFIG",
      "KAFKA_JAAS_CONF",
      "JAAS_CONFIG",
      "kafka_sasl_jaas_config",
    ]) {
      expect(isSecretName(name), name).toBe(true);
      expect(isSecretNamedSetting(name), name).toBe(false);
      const env = { [name]: jaas("alice-secret"), HOME: "/home/runner" };
      expect(agentEnvironment(env), name).toEqual({ HOME: "/home/runner" });
      expect(secretValues(env), name).toContain(jaas("alice-secret"));
    }
  });

  it("redacts a whole JAAS value even when its password is a plain doc example", () => {
    const env = { KAFKA_SASL_JAAS_CONFIG: jaas("alice-secret") };
    expect(redactText(`config: ${jaas("alice-secret")}`, secretValues(env))).toBe(`config: ${REDACTED}`);
  });

  it("hides a JAAS name that holds the path of a JAAS file, but does not redact the path", () => {
    const env = { KAFKA_JAAS_CONFIG: "/etc/kafka/kafka_server_jaas.conf" };
    expect(hiddenVariableNames(env)).toEqual(["KAFKA_JAAS_CONFIG"]);
    expect(secretValues(env)).toEqual([]);
    expect(redactText("read /etc/kafka/kafka_server_jaas.conf", secretValues(env))).toBe("read /etc/kafka/kafka_server_jaas.conf");
  });

  it("does not hide names where JAAS is not a word, nor Kafka names that hold no login", () => {
    for (const name of ["KAFKA_BROKER_ID", "KAFKA_OPTS", "KAFKA_SASL_MECHANISM", "JAASPER_HOME", "MY_JAASLIKE"]) {
      expect(isSecretName(name), name).toBe(false);
    }
    const opts = "-Djava.security.auth.login.config=/etc/kafka/kafka_server_jaas.conf";
    expect(isHiddenFromAgent("KAFKA_OPTS", opts)).toBe(false);
    expect(secretValues({ KAFKA_OPTS: opts })).toEqual([]);
  });

  it("redacts the password of a sasl.jaas.config line, whatever variable or file it is in", () => {
    const cases: [string, string][] = [
      [`sasl.jaas.config=${jaas(PASSWORD)}`, `sasl.jaas.config=${jaas(REDACTED)}`],
      [`sasl.jaas.config: ${jaas(PASSWORD)}`, `sasl.jaas.config: ${jaas(REDACTED)}`],
      ["ScramLoginModule required username='bob' password='Zq9vLm2pXr7t';", `ScramLoginModule required username='bob' password='${REDACTED}';`],
      [
        `{"sasl.jaas.config": "PlainLoginModule required username=\\"alice\\" password=\\"${PASSWORD}\\";"}`,
        `{"sasl.jaas.config": "PlainLoginModule required username=\\"alice\\" password=\\"${REDACTED}\\";"}`,
      ],
    ];
    for (const [text, redacted] of cases) {
      expect(redactText(text, []), text).toBe(redacted);
      expect(hasSecretValue(text), text).toBe(true);
    }
  });

  it("hides and redacts a JAAS login in a variable with any name", () => {
    const env = { BROKER_SETTINGS: jaas(PASSWORD) };
    expect(isHiddenFromAgent("BROKER_SETTINGS", env.BROKER_SETTINGS)).toBe(true);
    expect(secretValues(env)).toEqual([PASSWORD]);
  });

  it("keeps a JAAS line whose password is a placeholder, a variable, empty or a plain doc example", () => {
    for (const password of ["${KAFKA_PASSWORD}", "$KAFKA_PASSWORD", "", "alice-secret", "<password>", "changeme", "xxxxxxxx"]) {
      const text = `sasl.jaas.config=${jaas(password)}`;
      expect(redactText(text, []), text).toBe(text);
      expect(hasSecretValue(text), text).toBe(false);
    }
  });

  it("redacts a quoted keyword argument in code after '(' as well as after a space", () => {
    expect(redactText(`db = connect(password="${PASSWORD}")`, [])).toBe(`db = connect(password="${REDACTED}")`);
    expect(redactText(`db = connect(host=h, token='${PASSWORD}')`, [])).toBe(`db = connect(host=h, token='${REDACTED}')`);
    expect(redactText(`connect(password=${PASSWORD})`, [])).toBe(`connect(password=${REDACTED})`);
  });

  it("keeps code where the quote after '=' closes a string before the value", () => {
    for (const text of [
      'url = base + "&access_token="+accessTokenValue',
      'url = base + "&access_token=" + accessTokenValue',
      "query = '?token='+tokenValue2026",
      'make(token=make_token3(user))',
      'connect(password=hashlib.sha256(raw))',
      `connect(password="${PASSWORD} and more")`,
    ]) {
      expect(redactText(text, []), text).toBe(text);
    }
  });
});

describe("3.1: Java system properties and Gradle project properties", () => {
  it("redacts the value of a property whose last word holds a secret", () => {
    const cases: [string, string][] = [
      ["-Djavax.net.ssl.keyStorePassword=Kst0rePass99", `-Djavax.net.ssl.keyStorePassword=${REDACTED}`],
      ["JAVA_TOOL_OPTIONS=-Djavax.net.ssl.keyStorePassword=Kst0rePass99", `JAVA_TOOL_OPTIONS=-Djavax.net.ssl.keyStorePassword=${REDACTED}`],
      ["mvn deploy -Dgpg.passphrase=Gpg9pass9phrase -DskipTests", `mvn deploy -Dgpg.passphrase=${REDACTED} -DskipTests`],
      ["java -Doauth.client.secret=Zq9vLm2pXr7t -jar app.jar", `java -Doauth.client.secret=${REDACTED} -jar app.jar`],
      ["java -Dsecret=Zq9vLm2pXr7t -jar app.jar", `java -Dsecret=${REDACTED} -jar app.jar`],
      ["mvn sonar:sonar -Dsonar.token=Zq9vLm2pXr7t", `mvn sonar:sonar -Dsonar.token=${REDACTED}`],
      ["-Dspring.datasource.password=Pa55word99", `-Dspring.datasource.password=${REDACTED}`],
      ["-Dhttp.proxyPassword=Pa55word99", `-Dhttp.proxyPassword=${REDACTED}`],
      ["-Dservice.apiKey=Zq9vLm2pXr7t", `-Dservice.apiKey=${REDACTED}`],
      ['-Dspring.datasource.password="Pa55word99"', `-Dspring.datasource.password="${REDACTED}"`],
      ['java "-Dgpg.passphrase=Gpg9pass9phrase" -jar app.jar', `java "-Dgpg.passphrase=${REDACTED}" -jar app.jar`],
      ['{"args": ["-Djavax.net.ssl.trustStorePassword=Tr5tPass99"]}', `{"args": ["-Djavax.net.ssl.trustStorePassword=${REDACTED}"]}`],
      ["./gradlew publish -PsigningPassword=Hunter2Hunter2 -Pversion=1.2.3", `./gradlew publish -PsigningPassword=${REDACTED} -Pversion=1.2.3`],
      ["./gradlew publish -Psigning.password=Hunter2Hunter2", `./gradlew publish -Psigning.password=${REDACTED}`],
    ];
    for (const [text, redacted] of cases) {
      expect(redactText(text, []), text).toBe(redacted);
      expect(hasSecretValue(text), text).toBe(true);
    }
  });

  it("hides JAVA_TOOL_OPTIONS and MAVEN_OPTS that set one, and redacts only the value", () => {
    const env = {
      JAVA_TOOL_OPTIONS: "-Xmx2g -Djavax.net.ssl.keyStorePassword=Kst0rePass99",
      MAVEN_OPTS: "-Dgpg.passphrase=Gpg9pass9phrase -Dmaven.repo.local=/cache/m2",
      GRADLE_OPTS: "-Dorg.gradle.daemon=false",
    };
    expect(hiddenVariableNames(env)).toEqual(["JAVA_TOOL_OPTIONS", "MAVEN_OPTS"]);
    expect(agentEnvironment(env)).toEqual({ GRADLE_OPTS: "-Dorg.gradle.daemon=false" });
    expect(secretValues(env)).toEqual(["Gpg9pass9phrase", "Kst0rePass99"]);
  });

  it("keeps properties that are settings, placeholders or plain words", () => {
    for (const text of [
      "-Djavax.net.ssl.trustStorePassword=changeit",
      "-Dpassword.min.length=12345678",
      "-Dtoken.ttl=3600000",
      "-Dsecret.name=my-secret-2026",
      "-Dkeystore.password.file=/etc/keys/pass.txt",
      "-Dgpg.passphrase=${env.GPG_PASSPHRASE}",
      "-Dhttp.proxyPassword=$PROXY_PASSWORD",
      "-Dsonar.token=<token>",
      "-Dfile.encoding=UTF-8",
      "-Dusername=deploy2026bot",
      "-Dgpg.passphrase=",
      "-Ddb.password=settings.DB_PASSWORD_V2",
      "mvn -Pprod2026 -Dgpg.passphrase",
    ]) {
      expect(redactText(text, []), text).toBe(text);
      expect(hasSecretValue(text), text).toBe(false);
    }
  });

  it("needs the option to start the text or follow a space, a quote or '='", () => {
    for (const text of ["x-Dgpg.passphrase=Gpg9pass9phrase", "a/-Dgpg.passphrase=Gpg9pass9phrase", "--Dgpg.passphrase=Gpg9pass9phrase"]) {
      expect(redactText(text, []), text).toBe(text);
    }
  });

  it("keeps a quoted value that the same quote does not close", () => {
    const text = 'args = "-Dsonar.token="+sonarTokenValue';
    expect(redactText(text, [])).toBe(text);
  });
});

describe("3.2: names whose values are paths", () => {
  it("hides CREDENTIALS_DIRECTORY (systemd) but does not redact its path", () => {
    const env = { CREDENTIALS_DIRECTORY: "/run/credentials/app.service" };
    expect(isSecretName("CREDENTIALS_DIRECTORY")).toBe(true);
    expect(isSecretNamedSetting("CREDENTIALS_DIRECTORY")).toBe(true);
    expect(hiddenVariableNames(env)).toEqual(["CREDENTIALS_DIRECTORY"]);
    expect(secretValues(env)).toEqual([]);
    const text = "cat /run/credentials/app.service/db-password";
    expect(redactText(text, secretValues(env))).toBe(text);
  });

  it("treats any secret name that ends in _DIRECTORY as a setting, as it treats _DIR", () => {
    for (const name of ["SECRETS_DIRECTORY", "TOKEN_CACHE_DIRECTORY", "PASSWORD_STORE_DIRECTORY", "SECRETS_DIR"]) {
      expect(isSecretNamedSetting(name), name).toBe(true);
      expect(secretValues({ [name]: "/var/lib/app/secrets2" }), name).toEqual([]);
      expect(isHiddenFromAgent(name), name).toBe(true);
    }
  });

  it("still redacts a secret the value rules find in a _DIRECTORY value", () => {
    expect(secretValues({ SECRETS_DIRECTORY: "s3://key:Hunter2Hunter2@bucket/secrets" })).toEqual(["Hunter2Hunter2"]);
  });

  it("passes COOKIECUTTER_CONFIG (a template tool's config file) to the agent and never redacts it", () => {
    const env = { COOKIECUTTER_CONFIG: "/home/runner/.cookiecutterrc", PATH: "/usr/bin" };
    expect(isSecretName("COOKIECUTTER_CONFIG")).toBe(false);
    expect(hiddenVariableNames(env)).toEqual([]);
    expect(agentEnvironment(env)).toEqual(env);
    expect(secretValues(env)).toEqual([]);
  });

  it("still hides a secret name that starts with COOKIECUTTER", () => {
    for (const name of ["COOKIECUTTER_API_KEY", "COOKIECUTTER_TOKEN", "COOKIECUTTER_SESSION_COOKIE"]) {
      expect(isSecretName(name), name).toBe(true);
    }
    expect(secretValues({ COOKIECUTTER_API_KEY: "Zq9vLm2pXr7t" })).toEqual(["Zq9vLm2pXr7t"]);
  });

  it("does not redact a secret config name (_CONFIG or _CONF) that holds a path, but redacts its text", () => {
    const paths: [string, string][] = [
      ["DOCKER_AUTH_CONFIG", "/home/runner/.docker/config.json"],
      ["KUBE_CONFIG", "~/.kube/prod-cluster"],
      ["KAFKA_SASL_JAAS_CONFIG", "./config/client_jaas.conf"],
      ["SECRETS_CONF", "C:\\Users\\Runner\\secrets.yml"],
    ];
    for (const [name, path] of paths) {
      expect(isHiddenFromAgent(name, path), name).toBe(true);
      expect(secretValues({ [name]: path }), name).toEqual([]);
    }
    const auth = JSON.stringify({ auths: { "registry.example.com": { auth: "dXNlcjpwYXNzd29yZDEyMw==" } } });
    expect(secretValues({ DOCKER_AUTH_CONFIG: auth })).toContain(auth);
    expect(secretValues({ KUBE_CONFIG: "YXBpVmVyc2lvbjogdjEKY2x1c3RlcnM6" })).toContain("YXBpVmVyc2lvbjogdjEKY2x1c3RlcnM6");
  });

  it("redacts a secret config name whose value starts with '/' but is base64, not a path", () => {
    const value = "/9j4AAQSkZJRgABAQEASABIAAD";
    expect(secretValues({ KUBE_CONFIG: value })).toContain(value);
  });

  it("treats Terraform's GOOGLE_CLOUD_KEYFILE_JSON and GCLOUD_KEYFILE_JSON as credential file names", () => {
    const key = JSON.stringify({ type: "service_account", private_key_id: "abc123def456" });
    for (const name of ["GOOGLE_CLOUD_KEYFILE_JSON", "GCLOUD_KEYFILE_JSON"]) {
      expect(isHiddenFromAgent(name, "/secrets/gcp-key.json"), name).toBe(true);
      expect(secretValues({ [name]: "/secrets/gcp-key.json" }), name).toEqual([]);
      expect(secretValues({ [name]: key }), name).toContain(key);
    }
  });
});

describe("the new rules stay linear", () => {
  it("handles long hostile inputs quickly", () => {
    const hostile = [
      " -Da".repeat(50_000),
      `-D${"a".repeat(200_000)}`,
      `-D${"a.".repeat(100_000)}`,
      "=-D".repeat(60_000),
      "=-Da=".repeat(40_000),
      ` -Dx.password=${"\\".repeat(200_000)}`,
      ` -Dx.password=${'\\"'.repeat(100_000)}`,
      ' password="'.repeat(30_000),
      "(token='".repeat(30_000),
      `password=${"\\a".repeat(100_000)}`,
      ` password=\\${"\\".repeat(200_000)}"`,
      `${"_JAAS".repeat(40_000)}`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      redactText(text, []);
      hasSecretValue(text);
      secretValues({ X: text, KAFKA_SASL_JAAS_CONFIG: text, CREDENTIALS_DIRECTORY: text });
      isSecretName(text);
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
