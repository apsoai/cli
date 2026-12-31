/** A Go entry point that compiles and has the line where the CLI adds the MCP call. */
export const GO_MAIN = `package main

import (
	"app/autogen/routes"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func main() {
	var db *gorm.DB
	r := gin.New()
	api := r.Group("/api")
	routes.RegisterAllRoutes(api, db)
}
`;
