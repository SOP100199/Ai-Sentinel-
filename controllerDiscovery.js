const dgram = require("dgram");

const DISCOVERY_PORT = 4210;

let controller = {
    found: false,
    ip: null,
    port: 80,
    hostname: null,
    lastSeen: null
};


function discoverController(timeout = 1500) {

    return new Promise((resolve) => {

        const socket = dgram.createSocket("udp4");

        let finished = false;


        function finish(result) {

            if (finished) return;

            finished = true;

            try {
                socket.close();
            } catch {}

            resolve(result);
        }


        socket.on("message", (message, remote) => {

            try {

                const data =
                    JSON.parse(message.toString());

                if (
                    data.device !== "AI_SENTINEL"
                ) {
                    return;
                }


                controller = {

                    found: true,

                    ip:
                        data.ip ||
                        remote.address,

                    port:
                        data.port || 80,

                    hostname:
                        data.hostname ||
                        "sentinel.local",

                    lastSeen:
                        Date.now()
                };


                console.log(
                    `[SENTINEL] Controller found at ${controller.ip}`
                );


                finish(controller);

            } catch (error) {

                console.log(
                    "[DISCOVERY] Invalid response"
                );
            }
        });


        socket.bind(() => {

            socket.setBroadcast(true);

            const packet =
                Buffer.from(
                    "SENTINEL_DISCOVER"
                );


            socket.send(
                packet,
                0,
                packet.length,
                DISCOVERY_PORT,
                "255.255.255.255"
            );


            console.log(
                "[DISCOVERY] Searching for AI Sentinel..."
            );
        });


        setTimeout(() => {

            finish({

                found: false,

                ip: null,

                port: null,

                hostname: null,

                lastSeen: null

            });

        }, timeout);

    });
}


function getController() {

    return controller;
}


module.exports = {
    discoverController,
    getController
};