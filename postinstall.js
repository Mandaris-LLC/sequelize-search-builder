const { exec } = require('child_process');

// Install the git hooks only when working on this repo itself, not when installed as a dependency
if (process.env.INIT_CWD === process.cwd()) {
    exec('npm run install-husky', (error, stdout, stderr) => {
        if (error) {
            console.error(`Execution error: ${error}`);
            return;
        }
        console.log(`\nstdout: ${stdout}`);
        console.error(`stderr: ${stderr}`);
    });
}
