use std::io::Read;

fn main() {
    let mut raw = String::new();
    std::io::stdin()
        .read_to_string(&mut raw)
        .expect("read YAML from stdin");
    // The same entry point `axle check` uses: interpolate `${VAR}` from the process
    // environment, parse, and validate.
    match axle::config::GatewayConfig::from_yaml_str(&raw) {
        Ok(config) => println!("{}", serde_json::to_string(&config).expect("serialize config")),
        Err(error) => println!("ERR {error}"),
    }
}
